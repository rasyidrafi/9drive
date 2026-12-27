import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'bun:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const service = (name) => fileURLToPath(new URL(`../${name}/`, import.meta.url));
const wrapper = fileURLToPath(new URL('./safe-check.sh', import.meta.url));
const unit = (id) => `9drive-validation-00000000-0000-4000-8000-00000000000${id}.service`;
const script = (body, args) => ['-c', `source "$1"; shift; ${body}`, 'fixture', wrapper, ...args];
let root;
let child;

afterEach(() => {
  if (child?.exitCode === null && child.signalCode === null) child.kill();
  if (root) rmSync(root, { recursive: true, force: true });
  child = undefined;
  root = undefined;
});

test('only known focused and read-only checks run concurrently', () => {
  for (const [expected, ...args] of [
    ['light', 'bun', 'run', 'test', '--', 'tests/foo.test.ts'],
    ['light', 'bun', 'test', './tests/ai/foo.test.mjs'],
    ['light', 'bun', 'run', 'test', 'tests/ai/foo.test.ts'],
    ['light', 'bun', 'run', 'lint:dom'],
    ['heavy', 'bun', 'run', 'lint:bun'],
    ['heavy', 'bun', 'run', 'doctor'],
    ['heavy', 'bun', 'run', 'doctor:local'],
    ['exclusive', 'npm', 'test', '--', 'tests/foo.test.mjs'],
    ['exclusive', 'node', '--test', '--test-concurrency=1', 'tests/ai/foo.test.mjs'],
    ['exclusive', 'bun', 'run', 'test:1'],
    ['exclusive', 'bun', 'test', 'tests/foo.test.ts', '--update-snapshots'],
    ['exclusive', 'bun', 'run', 'build:ai'],
    ['exclusive', 'bun', 'run', 'build'],
    ['exclusive', 'bun', 'run', 'lint:fix'],
    ['exclusive', 'sh', '-c', 'bun run build'],
  ]) {
    const result = spawnSync('bash', script('profile "$@"', args), { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), expected, args.join(' '));
  }
});

test('typecheck aliases select the expected service cache and only exact scripts are heavy', () => {
  for (const [name, command, cache] of [
    ['backend', 'typecheck', 'core'],
    ['backend', 'typecheck:core', 'core'],
    ['backend', 'typecheck:ai', 'ai'],
    ['backend', 'typecheck:tests', 'tests'],
    ['frontend', 'typecheck', 'core'],
    ['frontend', 'typecheck:ai', 'ai'],
    ['frontend', 'typecheck:tests', ''],
    ['frontend', 'typecheck:core', ''],
  ]) {
    const args = ['bun', 'run', command];
    const check = (body, argv) => spawnSync('bash', script(body, argv), {
      cwd: service(name), encoding: 'utf8',
    });
    assert.equal(check('typecheck_cache "$@"', args).stdout.trim(), cache);
    assert.equal(check('profile "$@"', args).stdout.trim(), cache ? 'heavy' : 'exclusive');
    assert.equal(check('profile "$@"', [...args, '--help']).stdout.trim(), 'exclusive');
  }
});

test('cache locks block a second writer but not a different cache or service', () => {
  root = mkdtempSync(join(tmpdir(), '9drive-validation-'));
  const body = `
    cd "$2/backend"
    lock_typecheck_cache "$1" "$(typecheck_cache bun run typecheck)"
    (
      exec {cache_lock}>&-
      set +e
      flock() { command flock -n -E 75 "\${@:2}"; }
      lock_typecheck_cache "$1" "$(typecheck_cache bun run typecheck:core)"
      [[ $? == 75 ]] || exit 1
      lock_typecheck_cache "$1" "$(typecheck_cache bun run typecheck:ai)" || exit 2
      exec {cache_lock}>&-
      cd "$2/frontend"
      lock_typecheck_cache "$1" "$(typecheck_cache bun run typecheck)" || exit 3
    )`;
  mkdirSync(join(root, 'backend'));
  mkdirSync(join(root, 'frontend'));
  const result = spawnSync('bash', script(body, [root, root]), { timeout: 2000, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});

test('an exclusive request drains live leases and reclaims stale ones', async () => {
  root = mkdtempSync(join(tmpdir(), '9drive-validation-'));
  const state = join(root, 'state');
  const groups = join(root, 'groups');
  mkdirSync(state);
  mkdirSync(groups);
  mkdirSync(join(groups, unit(1)));
  mkdirSync(join(groups, unit(3)));
  mkdirSync(join(state, `lease.2.${unit(1)}`));
  mkdirSync(join(state, `lease.1.${unit(2)}`)); // no cgroup: stale lease

  child = spawn('bash', script('reserve "$@"', [state, groups, unit(3), '4']));
  const done = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  const deadline = Date.now() + 3000;
  while (readdirSync(state).includes(`lease.1.${unit(2)}`) && Date.now() < deadline) {
    await delay(20);
  }
  assert.deepEqual(readdirSync(state).sort(), ['admission.lock', `lease.2.${unit(1)}`]);
  rmdirSync(join(groups, unit(1)));
  assert.equal(await done, 0);
  assert.deepEqual(readdirSync(state).sort(), ['admission.lock', `lease.4.${unit(3)}`]);
}, 6000);

test('one heavy and two light cgroups fill the same four slots', () => {
  root = mkdtempSync(join(tmpdir(), '9drive-validation-'));
  const state = join(root, 'state');
  const groups = join(root, 'groups');
  mkdirSync(state);
  mkdirSync(groups);
  for (const [id, weight] of [[1, '2'], [2, '1'], [3, '1'], [4, '1']]) {
    mkdirSync(join(groups, unit(id)));
    if (id === 4) break;
    const result = spawnSync('bash', script('reserve "$@"', [state, groups, unit(id), weight]), {
      timeout: 1000,
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
  }
  const blocked = spawnSync('bash', script('reserve "$@"', [state, groups, unit(4), '1']), {
    timeout: 500,
  });
  assert.equal(blocked.error?.code, 'ETIMEDOUT');
  assert.ok(!readdirSync(state).includes(`lease.1.${unit(4)}`));
  rmdirSync(join(groups, unit(2)));
  const admitted = spawnSync('bash', script('reserve "$@"', [state, groups, unit(4), '1']), {
    timeout: 2000,
    encoding: 'utf8',
  });
  assert.equal(admitted.status, 0, admitted.stderr);
}, 6000);
