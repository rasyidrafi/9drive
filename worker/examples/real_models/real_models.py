"""OPTIONAL external worker plugin: real small CPU models for all six 9Drive tasks.

This module is an *example plugin*, not part of the 9Drive SDK/core. It is
loaded by the unmodified SDK via:

    PYTHONPATH=<worker>:<this dir> python -m nine_drive_worker run --plugin real_models:process

It dispatches on the exact (task, model_id, model_revision) triple from
grants.json next to this file and returns the inner result object defined by
contracts/worker/v1/PROTOCOL.md section 7. It never logs, persists, or sends
preview bytes or results anywhere; previews/results live only in memory.

Models (all public, weights only, no untrusted code execution):
  image.classification  OpenCV Zoo MobileNetV2 ONNX (fp32)          -> top-5 ImageNet labels mapped to taxonomy v1
  image.embedding       Xenova CLIP ViT-B/32 ONNX quantized vision  -> 512-d unit vector
  image.object_detection OpenCV Zoo YOLOX-S ONNX (fp32)             -> COCO boxes (NMS)
  face.analysis         OpenCV Zoo YuNet (detect) + SFace (embed)   -> faces with 128-d vectors
  image.ocr             Tesseract 5.5.0 binary (eng) via subprocess -> exact text
  image.caption         Xenova CLIP ViT-B/32 quantized (retrieval)  -> caption = best-matching
                        sentence from a vendored, fixed template bank (see caption_bank.json).
                        This is trained caption *retrieval* (zero-shot CLIP), NOT text generation.

CRNN/PP-OCR alternative: models/text_recognition_CRNN_EN_2021sep.onnx +
text_detection_en_ppocrv3_2023may.onnx are also downloaded by setup_models.py
and exercised by tests/test_plugin.py as a second, independent OCR check.
The shipped OCR handler uses Tesseract because it preserves case/spacing on
the fixture; CRNN-EN is lowercase-only by design (see README).

Configuration (env vars, all optional):
  NINE_DRIVE_REAL_MODELS_DIR  Model directory. Default: <this file's parent>/models
  NINE_DRIVE_TESSERACT_BIN    Tesseract executable (default: "tesseract" on PATH;
                              tests may point it at an extracted .deb tree)
  NINE_DRIVE_TESSDATA_PREFIX  TESSDATA_PREFIX for that executable (else inherit env/PATH default)

Model files must already be present on disk (see setup_models.py). Missing
weights raise PluginError("TEMPORARY") so the lease is retried, never faked.

Grant IDs/revisions match ^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,95}$ (backend tasks.ts
+ SDK MODEL regex); '+' is NOT allowed, hence e.g. "5.5.0-1b1" not "5.5.0-1+b1".
"""
from __future__ import annotations

import json
import math
import os
import re
import subprocess
import unicodedata
from io import BytesIO
from pathlib import Path

from nine_drive_worker import Job, PluginError

HERE = Path(__file__).resolve().parent
MODELS_DIR = Path(os.environ.get("NINE_DRIVE_REAL_MODELS_DIR", str(HERE / "models"))).expanduser()

# Exact grant triples (must match grants.json).
CLASSIFICATION_KEY = ("image.classification", "opencv-zoo/mobilenetv2", "2022apr-fp32")
EMBEDDING_KEY = ("image.embedding", "xenova/clip-vit-base-patch32", "quantized-6b7c52")
DETECTION_KEY = ("image.object_detection", "opencv-zoo/yolox-s", "2022nov-fp32")
FACE_KEY = ("face.analysis", "opencv-zoo/yunet-sface", "2023mar-2021dec")
OCR_KEY = ("image.ocr", "tesseract-5.5.0/eng", "5.5.0-1b1")
CAPTION_KEY = ("image.caption", "xenova/clip-vit-base-patch32", "quantized-6b7c52")

HANDLED = frozenset((CLASSIFICATION_KEY, EMBEDDING_KEY, DETECTION_KEY, FACE_KEY, OCR_KEY, CAPTION_KEY))

# ---------------------------------------------------------------------------
# Lazy singletons (loaded at most once per process, on first matching job)
# ---------------------------------------------------------------------------
_cache: dict = {}


def _need(path: Path) -> Path:
    if not path.is_file():
        raise PluginError("TEMPORARY")
    return path


def _load_image(preview: bytes):
    """Decode a preview WebP exactly like the server sends it.

    Core may send preview-384 (the Phase 2/E2E default) or preview-1536
    (newer high-detail rendition for OCR/face). Accept either via Pillow
    with a generous decompression cap; handlers downscale as needed. An
    animated WebP is rejected (no single still preview)."""
    try:
        import cv2
        import numpy as np
        from PIL import Image

        Image.MAX_IMAGE_PIXELS = 64 * 1024 * 1024
        with Image.open(BytesIO(preview), formats=["WEBP"]) as im:
            if getattr(im, "is_animated", False):
                raise PluginError("INVALID_INPUT")
            rgb = np.array(im.convert("RGB"))
    except PluginError:
        raise
    except Exception:
        raise PluginError("INVALID_INPUT") from None
    return rgb  # HxWx3 uint8 RGB


def _softmax(logits):
    import numpy as np

    x = np.asarray(logits, dtype=np.float64)
    x = x - x.max()
    e = np.exp(x)
    return e / e.sum()


# --- MobileNetV2 classification -------------------------------------------
# ImageNet-1K class names from the OpenCV Zoo mobilenet.py LABELS_IMAGENET_1K
# table (vendored in models/imagenet1k_labels.txt by setup_models.py).
#
# The classifier emits the server's taxonomy v1 hierarchy. ImageNet-1K is a
# flat 1000-class list, so the top five labels are mapped through conservative
# keyword buckets onto the exact master labels in taxonomy/seed.ts. Anything
# without a confident bucket is ignored (or falls back to the exclusive
# terminal ``other`` when nothing mapped). This mapping is specific to
# taxonomy v1; process() rejects other pinned versions as UNSUPPORTED.

_TAXONOMY_V1_REQUIRES_CHILD = {
    "animal": "other animal",
    "food": "other food",
    "document": "other document",
    "vehicle": "other vehicle",
}

_TAXONOMY_V1_RULES = (
    ("person", None, (
        "person", "man", "woman", "boy", "girl", "bride", "groom", "diver",
        "scuba diver", "ballplayer", "baseball player",
    )),
    ("animal", "insect", (
        "beetle", "butterfly", "moth", "dragonfly", "damselfly", "grasshopper", "cricket",
        "cockroach", "mantis", "cicada", "fly", "firefly", "housefly", "bee", "ant",
        "termite", "weevil", "ladybug", "lacewing", "mayfly", "stonefly", "caddisfly",
        "scorpion", "spider", "tarantula", "tick", "centipede", "millipede", "worm",
        "nematode", "flatworm", "snail", "slug", "crab", "lobster", "crayfish", "shrimp",
        "isopod", "barnacle", "jellyfish", "sea anemone", "coral", "starfish", "sea urchin",
        "sea cucumber", "caterpillar", "earthworm",
    )),
    ("animal", "cat", (
        "cat", "kitten", "tabby", "lynx", "cougar", "leopard", "jaguar", "lion", "tiger",
        "cheetah", "panther", "puma", "ocelot", "serval", "caracal", "wildcat",
    )),
    ("animal", "dog", (
        "dog", "puppy", "retriever", "terrier", "spaniel", "poodle", "collie", "hound",
        "dalmatian", "schnauzer", "chihuahua", "pug", "malamute", "husky", "samoyed",
        "keeshond", "groenendael", "malinois", "kelpie", "borzoi", "saluki", "whippet",
        "deerhound", "bloodhound", "dhole", "dingo", "basenji", "leonberg", "newfoundland",
        "pyrenees", "eskimo dog",
    )),
    ("animal", "bird", (
        "bird", "hen", "cock", "rooster", "chick", "ostrich", "robin", "jay", "magpie",
        "chickadee", "crane", "owl", "vulture", "eagle", "hawk", "kite", "albatross", "gull",
        "pelican", "penguin", "duck", "goose", "swan", "flamingo", "heron", "egret",
        "stork", "ibis", "spoonbill", "parrot", "macaw", "cockatoo", "lorikeet", "peacock",
        "quail", "partridge", "grouse", "turkey", "hummingbird", "kingfisher", "woodpecker",
        "finch", "sparrow", "swallow", "warbler", "oriole", "bunting", "tanager", "toucan",
        "hornbill", "bird of paradise", "bald eagle", "black swan", "white stork",
    )),
    ("animal", "fish and aquatic animals", (
        "fish", "shark", "ray", "stingray", "salmon", "goldfish", "puffer", "eel", "tench",
        "barracouta", "coho", "anemonefish", "clownfish", "great white shark", "hammerhead",
        "tiger shark", "electric ray", "snorkel", "diving",
    )),
    ("animal", "horse and farm animals", (
        "horse", "pony", "stallion", "mare", "ox", "cow", "bull", "bison", "buffalo", "sheep",
        "ram", "goat", "ibex", "pig", "hog", "boar", "llama", "alpaca", "camel", "donkey",
        "mule", "yak", "water buffalo", "sorrel", "zebra",
    )),
    ("animal", "wild animal", (
        "fox", "wolf", "coyote", "jackal", "hyena", "bear", "elephant", "giraffe", "deer",
        "elk", "moose", "antelope", "gazelle", "impala", "hartebeest", "monkey", "ape",
        "gorilla", "chimpanzee", "orangutan", "gibbon", "baboon", "macaque", "lemur",
        "marmoset", "squirrel", "rabbit", "hare", "cottontail", "angora", "hamster",
        "guinea pig", "porcupine", "beaver", "marmot", "platypus", "koala", "wombat",
        "badger", "otter", "skunk", "weasel", "mink", "polecat", "ferret", "mongoose",
        "meerkat", "armadillo", "sloth", "anteater", "pangolin", "hyrax", "dugong", "sea cow",
        "bat", "humpback", "rorqual", "grey whale", "killer whale", "sea lion", "walrus",
        "chow", "chameleon", "iguana", "gecko", "lizard", "python", "cobra", "boa",
        "turtle", "terrapin", "alligator", "crocodile", "salamander", "newt", "axolotl",
        "frog", "toad", "bullfrog", "tailed frog", "tree frog", "dung beetle", "rhinoceros",
        "hippopotamus", "rat", "mouse", "gerbil", "bandicoot", "wombat", "echidna",
    )),
    ("plant", "tree", ("tree", "oak", "pine", "palm", "yew", "redwood", "sequoia", "cypress",
                       "fir", "beech", "birch", "elm", "willow", "acacia", "baobab", "bamboo",
                       "banyan", "maple", "chestnut", "buckeye", "pinecone", "acorn")),
    ("plant", "flower", ("flower", "daisy", "rose", "tulip", "orchid", "poppy", "sunflower",
                          "dandelion", "primrose", "geranium", "hibiscus", "lotus", "rapeseed",
                          "lady's slipper", "marigold", "zinnia", "petunia", "carnation",
                          "passionflower", "thistle", "cornflower", "bellflower")),
    ("plant", "foliage and grass", ("foliage", "leaf", "grass", "fern", "moss", "vine", "ivy",
                                     "clover", "weed", "shrub", "bush")),
    ("plant", "fruit or vegetable plant", ("fruit or vegetable plant", "vegetable plant")),
    ("plant", "houseplant", ("potted plant", "houseplant", "flowerpot")),
    ("plant", "other plant", ("plant", "fungus", "mushroom", "agaric", "bolete", "gyromitra",
                               "coral fungus", "stinkhorn", "earthstar", "cactus", "succulent",
                               "algae", "seaweed", "kelp")),
    ("food", "dish or meal", (
        "pizza", "cheeseburger", "hamburger", "burger", "hotdog", "hot dog", "sandwich",
        "bagel", "pretzel", "bun", "loaf", "bread", "dough", "carbonara", "spaghetti",
        "lasagna", "pasta", "meatloaf", "stew", "soup", "consomme", "hot pot", "burrito",
        "taco", "trifle", "potpie",
    )),
    ("food", "fruit", (
        "banana", "orange", "lemon", "fig", "pineapple", "jackfruit", "custard apple",
        "pomegranate", "strawberry", "granny smith", "apple",
    )),
    ("food", "vegetable", (
        "broccoli", "cauliflower", "cabbage", "artichoke", "zucchini", "cucumber",
        "bell pepper", "mushroom", "squash", "acorn squash", "cardoon", "rapeseed", "ear",
        "corn",
    )),
    ("food", "drink", (
        "espresso", "coffee", "eggnog", "red wine", "wine", "beer", "cocktail", "curacao",
        "drink", "milk", "cream", "water bottle", "pop bottle", "beer bottle", "wine bottle",
        "eggnog", "tea", "juice", "soda",
    )),
    ("food", "dessert or snack", (
        "ice cream", "ice lolly", "dessert", "cake", "cheesecake", "cupcake", "pudding",
        "mousse", "chocolate sauce", "trifle", "doughnut", "donut", "cookie", "candy",
        "pretzel", "chips", "popcorn",
    )),
    ("food", "packaged food", ("packaged food", "carton", "packet", "jar", "tin", "canned")),
    ("food", "other food", ("food", "cheese", "butter", "egg", "omelet", "guacamole", "salsa",
                             "soup", "sauce", "oil", "vinegar", "seasoning", "spice", "flour")),
    ("document", "letter or paperwork", ("letter", "paperwork", "notebook", "envelope")),
    ("document", "receipt or invoice", ("receipt", "invoice")),
    ("document", "book or newspaper page", ("book", "comic book", "book jacket", "newspaper",
                                            "crossword puzzle", "binder")),
    ("document", "form", ("form",)),
    ("document", "sign, poster, or label", ("sign", "poster", "label", "menu", "street sign",
                                            "traffic sign", "price tag")),
    ("document", "other document", ("document", "documentation", "folder", "file")),
    ("screenshot", "app or phone UI", ("app", "phone ui", "application")),
    ("screenshot", "chat or social media", ("chat", "social media")),
    ("screenshot", "web page", ("web site", "website", "web page")),
    ("screenshot", "desktop or window", ("desktop", "window", "window screen")),
    ("screenshot", "code or terminal", ("code", "terminal")),
    ("screenshot", "game screen", ("game screen", "video game", "screen")),
    ("screenshot", "other screen content", ("monitor", "display")),
    ("vehicle", "car", ("car", "cab", "jeep", "limousine", "convertible", "sports car", "minivan",
                         "station wagon", "beach wagon", "ambulance", "police van", "taxi")),
    ("vehicle", "motorcycle", ("motorcycle", "moped", "motor scooter", "scooter")),
    ("vehicle", "bicycle", ("bicycle", "bike", "tricycle", "unicycle", "mountain bike")),
    ("vehicle", "bus or truck", ("bus", "school bus", "minibus", "trolleybus", "truck",
                                  "garbage truck", "fire engine", "pickup", "tow truck",
                                  "trailer truck", "moving van", "snowplow", "tractor",
                                  "harvester", "thresher")),
    ("vehicle", "train", ("train", "locomotive", "passenger car", "freight car", "tram",
                           "streetcar", "trolley", "electric locomotive", "steam locomotive")),
    ("vehicle", "boat or ship", ("boat", "ship", "liner", "container ship", "motorboat",
                                  "speedboat", "lifeboat", "canoe", "kayak", "catamaran",
                                  "trimaran", "sailboat", "yacht", "schooner", "pirate",
                                  "submarine", "barge", "gondola", "ferry")),
    ("vehicle", "aircraft", ("aircraft", "airplane", "airliner", "airship", "balloon", "spaceship",
                              "warplane", "helicopter", "glider", "seaplane", "jet", "fighter",
                              "wing")),
    ("vehicle", "other vehicle", ("vehicle", "cart", "sled", "sleigh", "wheelbarrow")),
    ("landscape", "mountain or hill", ("alp", "mountain", "cliff", "valley", "volcano",
                                        "promontory", "hillside", "ridge", "geyser", "mesa")),
    ("landscape", "beach or coast", ("seashore", "beach", "coast", "lakeside", "lakeshore",
                                      "sandbar", "coral reef", "reef")),
    ("landscape", "forest", ("forest", "rainforest", "jungle", "woodland", "grove")),
    ("landscape", "park or garden", ("park", "garden", "lawn", "orchard", "vineyard", "meadow")),
    ("landscape", "river, lake, or waterfall", ("river", "stream", "waterfall", "lake", "pond",
                                                 "swamp", "marsh", "glacier", "hot spring", "spring")),
    ("landscape", "field or farmland", ("field", "farmland", "hay", "pasture", "cropland")),
    ("landscape", "other landscape", ("landscape", "desert", "tundra", "steppe", "plateau")),
    ("building", "house", ("house", "cottage", "log cabin", "cabin", "bungalow", "hut",
                            "mobile home", "boathouse", "barn")),
    ("building", "city building", ("skyscraper", "office building", "cityscape", "town",
                                    "village", "storefront", "bakery", "barbershop", "bookshop",
                                    "butcher shop", "confectionery", "grocery store", "shoe shop",
                                    "tobacco shop", "toyshop", "restaurant", "cinema", "mall",
                                    "hotel")),
    ("building", "landmark or monument", ("castle", "palace", "church", "mosque", "monastery",
                                            "library", "dome", "obelisk", "monument", "memorial",
                                            "arch", "bridge", "viaduct", "dam", "pier", "dock",
                                            "lighthouse", "tower", "windmill", "fountain", "gazebo",
                                            "stupa", "totem pole", "megalith", "triumphal arch")),
    ("building", "street or urban scene", ("street", "city", "urban", "crosswalk", "sidewalk",
                                             "traffic light", "parking meter", "street sign")),
    ("building", "architecture detail", ("roof", "thatched roof", "tile roof", "door", "window",
                                           "column", "pillar", "stairs", "staircase", "balcony")),
    ("building", "construction site", ("construction", "crane", "scaffolding", "excavator",
                                         "bulldozer", "cement mixer")),
    ("building", "other building", ("building", "greenhouse", "planetarium", "hospital", "jail",
                                     "prison", "palace")),
    ("interior", "living area", ("living room", "living area", "couch", "sofa", "fireplace")),
    ("interior", "bedroom", ("bedroom", "bed", "bunk bed", "four-poster", "pillow", "quilt")),
    ("interior", "kitchen", ("kitchen", "stove", "oven", "microwave", "refrigerator",
                              "dishwasher", "sink", "dining table", "table", "counter")),
    ("interior", "bathroom", ("bathroom", "bathtub", "toilet", "toilet seat", "washbasin",
                               "shower", "shower curtain", "shower cap", "towel")),
    ("interior", "workspace or office", ("desk", "office", "workspace", "bookcase", "file cabinet",
                                           "china cabinet", "cabinet", "wardrobe", "chest", "chiffonier")),
    ("interior", "commercial interior", ("store", "shop", "restaurant interior", "bar", "cafe")),
    ("interior", "other interior", ("interior", "room", "ceiling", "wall", "floor")),
    ("everyday object", "furniture", ("chair", "table", "couch", "sofa", "bed", "cabinet", "desk",
                                       "bookcase", "wardrobe", "chest", "bench", "stool", "mirror",
                                       "lamp", "chandelier", "clock")),
    ("everyday object", "clothing and accessories", ("jersey", "sweatshirt", "cardigan", "suit",
                                                      "kimono", "abaya", "gown", "cloak", "poncho",
                                                      "t-shirt", "bikini", "maillot", "miniskirt",
                                                      "sarong", "jean", "overall", "hoodie", "vest",
                                                      "sock", "wig", "sunglasses", "mask", "helmet",
                                                      "boot", "shoe", "sandal", "clog", "loafer",
                                                      "necklace", "tie", "apron", "hat", "cap",
                                                      "uniform", "brassiere", "overskirt", "skirt",
                                                      "dress")),
    ("everyday object", "electronics", ("computer", "laptop", "notebook computer", "desktop computer",
                                         "monitor", "screen", "television", "tv", "keyboard",
                                         "mouse", "modem", "printer", "photocopier", "radio",
                                         "cassette", "cassette player", "tape player", "cd player",
                                         "ipod", "cellular telephone", "cell phone", "telephone",
                                         "pay-phone", "dial telephone", "remote control", "joystick",
                                         "calculator", "headphone", "microphone", "loudspeaker",
                                         "camera", "projector", "oscilloscope", "disk", "hard disc")),
    ("everyday object", "toy or game", ("toy", "ball", "teddy", "doll", "puzzle", "game",
                                         "chessboard", "dice", "kite", "soccer ball", "basketball",
                                         "baseball", "tennis ball", "golf ball", "volleyball",
                                         "ping-pong ball", "rugby ball", "football helmet")),
    ("everyday object", "tool or equipment", ("tool", "hammer", "saw", "chainsaw", "axe", "shovel",
                                               "broom", "mop", "bucket", "ladder", "pliers",
                                               "screwdriver", "drill", "wrench", "scissors",
                                               "knife", "fork", "spoon", "brush", "rope", "chain",
                                               "padlock", "key", "lock", "mousetrap", "oil filter",
                                               "muzzle", "neck brace", "crutch", "stethoscope")),
    ("everyday object", "product or packaging", ("bottle", "jar", "carton", "packet", "bag", "purse",
                                                  "backpack", "suitcase", "box", "crate", "barrel",
                                                  "drum", "can", "tin", "plastic bag", "pill bottle",
                                                  "soap dispenser", "lotion", "perfume", "vase")),
    ("everyday object", "artwork", ("painting", "sculpture", "statue", "vase", "mosaic", "tapestry",
                                     "stained glass", "comic book", "book jacket")),
    ("everyday object", "other object", ("object", "umbrella", "candle", "basket", "watering can",
                                          "bottle opener", "corkscrew", "opener", "scale", "thermometer",
                                          "tripod", "umbrella", "fan", "heater", "toaster", "blender",
                                          "plate", "bowl", "cup", "mug", "pot", "pan", "kettle")),
)


def _taxonomy_v1_label(label):
    """Map one ImageNet label to ``(root, child|None)`` in taxonomy v1, or None."""
    text = label.lower()
    word = lambda value: re.search(r"(?<![a-z])" + re.escape(value) + r"(?![a-z])", text) is not None
    for root, child, keywords in _TAXONOMY_V1_RULES:
        if any(word(keyword) for keyword in keywords):
            return root, child
    return None


def _taxonomy_v1_result(rows):
    """Fold a list of ``(ImageNet label, probability)`` into taxonomy v1."""
    roots = {}
    unknown = 0.0
    for label, probability in rows:
        mapped = _taxonomy_v1_label(label)
        if mapped is None:
            unknown += probability
            continue
        root, child = mapped
        bucket = roots.setdefault(root, {"score": 0.0, "children": {}})
        bucket["score"] += probability
        if child is not None:
            bucket["children"][child] = bucket["children"].get(child, 0.0) + probability
    if not roots:
        return {"taxonomyVersion": 1, "labels": [
            {"label": "other", "score": min(1.0, max(0.0, unknown))},
        ]}
    labels = []
    for root_label, bucket in sorted(roots.items(), key=lambda item: -item[1]["score"]):
        score = min(1.0, max(0.0, bucket["score"]))
        children = sorted(bucket["children"].items(), key=lambda item: -item[1])[:4]
        if root_label in _TAXONOMY_V1_REQUIRES_CHILD and not children:
            children = [(_TAXONOMY_V1_REQUIRES_CHILD[root_label], score)]
        entry = {"label": root_label, "score": score}
        if children:
            entry["children"] = [
                {"label": child, "score": min(1.0, max(0.0, child_score))}
                for child, child_score in children
            ]
        labels.append(entry)
    return {"taxonomyVersion": 1, "labels": labels}


def _mobilenet():
    if "mobilenet" not in _cache:
        import cv2

        _need(MODELS_DIR / "image_classification_mobilenetv2_2022apr.onnx")
        _need(MODELS_DIR / "imagenet1k_labels.txt")
        net = cv2.dnn.readNet(str(MODELS_DIR / "image_classification_mobilenetv2_2022apr.onnx"))
        labels = (MODELS_DIR / "imagenet1k_labels.txt").read_text(encoding="utf-8").splitlines()
        if len(labels) != 1000:
            raise PluginError("TEMPORARY")
        _cache["mobilenet"] = (net, labels)
    return _cache["mobilenet"]


def _classify(rgb) -> dict:
    import cv2
    import numpy as np

    net, labels = _mobilenet()
    img = cv2.resize(rgb, (256, 256))
    img = img[16:240, 16:240]  # 224x224 center crop (Zoo demo preprocessing)
    blob = (img / 255.0 - np.array([0.485, 0.456, 0.406])) / np.array([0.229, 0.224, 0.225])
    net.setInput(blob.transpose(2, 0, 1)[None].astype(np.float32))
    probs = _softmax(net.forward()[0])
    top = np.argsort(probs)[::-1][:5]
    rows = [(labels[int(i)], float(probs[i])) for i in top]
    return _taxonomy_v1_result(rows)


# --- CLIP (embedding + caption retrieval) ---------------------------------
def _clip_sessions():
    if "clip" not in _cache:
        import onnxruntime as ort

        clip_dir = MODELS_DIR / "clip"
        _need(clip_dir / "onnx" / "vision_model_quantized.onnx")
        _need(clip_dir / "onnx" / "text_model_quantized.onnx")
        _need(clip_dir / "tokenizer.json")
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = max(1, min(4, os.cpu_count() or 1))
        opts.inter_op_num_threads = 1
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        vis = ort.InferenceSession(
            str(clip_dir / "onnx" / "vision_model_quantized.onnx"),
            sess_options=opts, providers=["CPUExecutionProvider"],
        )
        txt = ort.InferenceSession(
            str(clip_dir / "onnx" / "text_model_quantized.onnx"),
            sess_options=opts, providers=["CPUExecutionProvider"],
        )
        _cache["clip"] = (vis, txt)
    return _cache["clip"]


def _clip_image_vector(rgb):
    import cv2
    import numpy as np

    vis, _ = _clip_sessions()
    h, w = rgb.shape[:2]
    scale = 224 / min(h, w)
    resized = cv2.resize(rgb, (round(w * scale), round(h * scale)), interpolation=cv2.INTER_CUBIC)
    y0, x0 = (resized.shape[0] - 224) // 2, (resized.shape[1] - 224) // 2
    crop = resized[y0:y0 + 224, x0:x0 + 224].astype(np.float32) / 255.0
    mean = np.array([0.48145466, 0.4578275, 0.40821073], dtype=np.float32)
    std = np.array([0.26862954, 0.26130258, 0.27577711], dtype=np.float32)
    blob = ((crop - mean) / std).transpose(2, 0, 1)[None].astype(np.float32)
    vec = vis.run(None, {"pixel_values": blob})[0][0].astype(np.float64)
    norm = float(np.linalg.norm(vec)) or 1.0
    return vec / norm


def _clip_text_vectors(texts):
    import numpy as np
    from tokenizers import Tokenizer

    _, txt = _clip_sessions()
    tok = _cache.get("clip_tokenizer")
    if tok is None:
        tok = Tokenizer.from_file(str(MODELS_DIR / "clip" / "tokenizer.json"))
        _cache["clip_tokenizer"] = tok
    rows = [tok.encode(t).ids[:77] for t in texts]
    ids = np.zeros((len(rows), 77), dtype=np.int64)
    for i, row in enumerate(rows):
        ids[i, :len(row)] = row
    out = txt.run(None, {"input_ids": ids})[0].astype(np.float64)
    norms = np.linalg.norm(out, axis=1, keepdims=True)
    norms[norms == 0] = 1.0
    return out / norms


def _embed(rgb) -> dict:
    vec = _clip_image_vector(rgb)
    return {"vector": [float(v) for v in vec]}


def _caption_bank() -> list:
    if "caption_bank" not in _cache:
        path = HERE / "caption_bank.json"
        try:
            bank = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            raise PluginError("TEMPORARY") from None
        if type(bank) is not list or not bank or not all(isinstance(s, str) and s.strip() for s in bank):
            raise PluginError("TEMPORARY")
        _cache["caption_bank"] = bank
    return _cache["caption_bank"]


def _caption(rgb) -> dict:
    bank = _caption_bank()
    img_vec = _clip_image_vector(rgb)
    text_vecs = _clip_text_vectors(bank)
    best = int((text_vecs @ img_vec).argmax())
    caption = unicodedata.normalize("NFC", bank[best]).strip()
    if not caption:
        raise PluginError("INFERENCE_FAILED")
    return {"caption": caption}


# --- YOLOX-S object detection ---------------------------------------------
_COCO80 = (
    "person", "bicycle", "car", "motorcycle", "airplane", "bus", "train", "truck", "boat",
    "traffic light", "fire hydrant", "stop sign", "parking meter", "bench", "bird", "cat",
    "dog", "horse", "sheep", "cow", "elephant", "bear", "zebra", "giraffe", "backpack",
    "umbrella", "handbag", "tie", "suitcase", "frisbee", "skis", "snowboard", "sports ball",
    "kite", "baseball bat", "baseball glove", "skateboard", "surfboard", "tennis racket",
    "bottle", "wine glass", "cup", "fork", "knife", "spoon", "bowl", "banana", "apple",
    "sandwich", "orange", "broccoli", "carrot", "hot dog", "pizza", "donut", "cake",
    "chair", "couch", "potted plant", "bed", "dining table", "toilet", "tv", "laptop",
    "mouse", "remote", "keyboard", "cell phone", "microwave", "oven", "toaster", "sink",
    "refrigerator", "book", "clock", "vase", "scissors", "teddy bear", "hair drier",
    "toothbrush",
)
assert len(_COCO80) == 80


def _yolox(rgb) -> dict:
    import cv2
    import numpy as np

    if "yolox" not in _cache:
        _need(MODELS_DIR / "object_detection_yolox_2022nov.onnx")
        _cache["yolox"] = cv2.dnn.readNet(str(MODELS_DIR / "object_detection_yolox_2022nov.onnx"))
    net = _cache["yolox"]
    h, w = rgb.shape[:2]
    padded = np.ones((640, 640, 3), dtype=np.float32) * 114.0
    ratio = min(640 / h, 640 / w)
    resized = cv2.resize(rgb, (int(w * ratio), int(h * ratio)), interpolation=cv2.INTER_LINEAR).astype(np.float32)
    padded[:int(h * ratio), :int(w * ratio)] = resized
    net.setInput(padded.transpose(2, 0, 1)[None].astype(np.float32))
    dets = net.forward(net.getUnconnectedOutLayersNames())[0][0].copy()

    grids, strides = [], []
    for stride in (8, 16, 32):
        size = 640 // stride
        xv, yv = np.meshgrid(np.arange(size), np.arange(size))
        grid = np.stack((xv, yv), 2).reshape(1, -1, 2)
        grids.append(grid)
        strides.append(np.full((1, grid.shape[1], 1), stride))
    grids = np.concatenate(grids, 1)
    strides = np.concatenate(strides, 1)
    dets[:, :2] = (dets[:, :2] + grids) * strides
    dets[:, 2:4] = np.exp(dets[:, 2:4]) * strides

    boxes_xywh = np.ones_like(dets[:, :4])
    boxes_xywh[:, 0] = dets[:, 0] - dets[:, 2] / 2
    boxes_xywh[:, 1] = dets[:, 1] - dets[:, 3] / 2
    boxes_xywh[:, 2] = dets[:, 2]
    boxes_xywh[:, 3] = dets[:, 3]
    scores = dets[:, 4:5] * dets[:, 5:]
    max_scores = np.amax(scores, axis=1)
    max_idx = np.argmax(scores, axis=1)
    keep = cv2.dnn.NMSBoxesBatched(
        boxes_xywh.tolist(), max_scores.tolist(), max_idx.tolist(), 0.35, 0.5
    )
    candidates = np.concatenate([boxes_xywh, max_scores[:, None], max_idx[:, None]], axis=1)

    objects = []
    for k in keep:
        x, y, bw, bh, score, cls = (float(v) for v in candidates[k])
        left = max(0.0, min(1.0, (x / ratio) / w))
        top = max(0.0, min(1.0, (y / ratio) / h))
        right = max(0.0, min(1.0, ((x + bw) / ratio) / w))
        bottom = max(0.0, min(1.0, ((y + bh) / ratio) / h))
        if not (left < right and top < bottom):
            continue
        objects.append({"label": _COCO80[int(cls)], "box": [left, top, right, bottom], "score": float(score)})
        if len(objects) >= 64:
            break
    objects.sort(key=lambda o: -o["score"])
    return {"objects": objects}


# --- Face analysis: YuNet detection + SFace embedding ----------------------
def _faces(rgb) -> dict:
    import cv2
    import numpy as np

    if "yunet" not in _cache:
        _need(MODELS_DIR / "face_detection_yunet_2023mar.onnx")
        _need(MODELS_DIR / "face_recognition_sface_2021dec.onnx")
        _cache["yunet"] = cv2.FaceDetectorYN.create(
            str(MODELS_DIR / "face_detection_yunet_2023mar.onnx"), "", (0, 0), 0.6, 0.3, 5000
        )
        _cache["sface"] = cv2.FaceRecognizerSF.create(
            str(MODELS_DIR / "face_recognition_sface_2021dec.onnx"), ""
        )
    detector, recognizer = _cache["yunet"], _cache["sface"]
    h, w = rgb.shape[:2]
    detector.setInputSize((w, h))
    bgr = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
    _, detections = detector.detect(bgr)
    if detections is None:
        return {"faces": []}
    faces = []
    for det in detections[:16]:
        x, y, bw, bh = float(det[0]), float(det[1]), float(det[2]), float(det[3])
        score = float(det[14])
        left = max(0.0, min(1.0, x / w))
        top = max(0.0, min(1.0, y / h))
        right = max(0.0, min(1.0, (x + bw) / w))
        bottom = max(0.0, min(1.0, (y + bh) / h))
        if not (left < right and top < bottom):
            continue
        aligned = recognizer.alignCrop(bgr, det)
        vec = recognizer.feature(aligned)[0].astype(np.float64)
        norm = float(np.linalg.norm(vec)) or 1.0
        vec = vec / norm
        faces.append({
            "box": [left, top, right, bottom],
            "score": score,
            "vector": [float(v) for v in vec[:512]],
        })
    faces.sort(key=lambda f: -f["score"])
    return {"faces": faces}


# --- OCR via Tesseract binary ----------------------------------------------
def _tesseract_bin() -> str:
    return os.environ.get("NINE_DRIVE_TESSERACT_BIN") or "tesseract"


def _ocr(rgb) -> dict:
    import cv2

    prefix = os.environ.get("NINE_DRIVE_TESSDATA_PREFIX") or os.environ.get("TESSDATA_PREFIX")
    env = dict(os.environ)
    if prefix:
        env["TESSDATA_PREFIX"] = prefix
    ok, png = cv2.imencode('.png', cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR))
    if not ok:
        raise PluginError("INFERENCE_FAILED")
    try:
        proc = subprocess.run(
            [_tesseract_bin(), "stdin", "stdout", "--psm", "6", "-l", "eng"],
            input=png.tobytes(), capture_output=True, timeout=120, env=env, check=False,
        )
    except (FileNotFoundError, subprocess.TimeoutExpired):
        raise PluginError("TEMPORARY") from None
    if proc.returncode != 0:
        raise PluginError("INFERENCE_FAILED")
    return {"text": proc.stdout.decode('utf-8')}


# --- Plugin entry point ------------------------------------------------------
def process(preview: bytes, job: Job) -> dict:
    key = (job.task, job.model_id, job.model_revision)
    if key == CLASSIFICATION_KEY and job.taxonomy_version != 1:
        raise PluginError("UNSUPPORTED")
    handler = {
        CLASSIFICATION_KEY: _classify,
        EMBEDDING_KEY: _embed,
        DETECTION_KEY: _yolox,
        FACE_KEY: _faces,
        OCR_KEY: _ocr,
        CAPTION_KEY: _caption,
    }.get(key)
    if handler is None:
        raise PluginError("UNSUPPORTED")
    if type(preview) is not bytes or not preview:
        raise PluginError("INVALID_INPUT")
    rgb = _load_image(preview)
    try:
        result = handler(rgb)
    except PluginError:
        raise
    except Exception:
        raise PluginError("INFERENCE_FAILED") from None
    # Final finite-number guard (SDK re-validates, but never hand it NaN/inf).
    def _finite(obj):
        if isinstance(obj, float) and not math.isfinite(obj):
            raise PluginError("INFERENCE_FAILED")
        if isinstance(obj, dict):
            for v in obj.values():
                _finite(v)
        elif isinstance(obj, list):
            for v in obj:
                _finite(v)

    _finite(result)
    return result
