from flask import request
from moto.moto_server.werkzeug_app import create_backend_app

app = create_backend_app('s3')


@app.after_request
def cors(response):
    if request.headers.get('Origin') == 'http://frontend':
        response.headers['Access-Control-Allow-Origin'] = 'http://frontend'
        response.headers['Access-Control-Allow-Methods'] = 'GET, HEAD, PUT, POST, DELETE, OPTIONS'
        response.headers['Access-Control-Allow-Headers'] = '*'
        response.headers['Access-Control-Expose-Headers'] = 'ETag, x-amz-checksum-sha256, x-amz-version-id'
        response.headers.add('Vary', 'Origin')
    return response


app.run(host='0.0.0.0', port=5000, threaded=True,
        ssl_context=('/server/server.crt', '/server/server.key'))
