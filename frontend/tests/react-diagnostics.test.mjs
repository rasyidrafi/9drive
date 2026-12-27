import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { test } from 'bun:test'

function lint(input, status = 1) {
  const result = spawnSync('bun', [
    'lint', '--no-script', '-c', 'doctor.config.json', '--no-inline-config',
    '--stdin', '--stdin-filename', 'src/doctor-fixture.tsx', '-f', 'json',
  ], { cwd: fileURLToPath(new URL('..', import.meta.url)), input, encoding: 'utf8' })
  assert.ifError(result.error)
  assert.equal(result.status, status, result.stderr || result.stdout)
  assert.doesNotMatch(result.stderr, /unsupported|not supported/)
  return JSON.parse(result.stdout).diagnostics
}

test('doctor runs native Hooks, accessibility and unsafe JSX checks without inline suppression', () => {
  const codes = lint(`
    /* eslint-disable */
    import { useEffect, useState } from 'react'
    eval('true')
    export function Example({ active, count }: { active: boolean; count: number }) {
      if (active) useState(0)
      useEffect(() => { console.log(count) }, [])
      return <><img /><div dangerouslySetInnerHTML={{ __html: '<b />' }} /></>
    }
  `).map(item => item.code)
  for (const code of [
    'react-hooks(rules-of-hooks)', 'react-hooks(exhaustive-deps)', 'jsx-a11y(alt-text)', 'react(no-danger)', 'eslint(no-eval)',
  ]) {
    assert.ok(codes.includes(code), `${code} did not run`)
  }
})

test('effects require matching teardown for directly acquired resources', () => {
  const diagnostics = lint(`
    import React, { useEffect as effect } from 'react'
    export function Demo({ other }: { other: Window }) {
      const setup = () => {
        const handler = () => {}
        const different = () => {}
        window.addEventListener('resize', handler, true)
        window.addEventListener('scroll', handler)
        window.addEventListener('blur', handler)
        window.addEventListener('focus', () => {})
        const timer = setInterval(handler, 100)
        const frame = requestAnimationFrame(handler)
        const observer = new ResizeObserver(handler)
        observer.observe(document.body)
        const url = URL.createObjectURL(new Blob())
        return () => {
          window.removeEventListener('resize', handler, false)
          other.removeEventListener('scroll', handler)
          window.removeEventListener('blur', different)
          window.removeEventListener('focus', () => {})
          clearTimeout(timer)
        }
      }
      effect(setup)
      React.useLayoutEffect(async () => {})
      return null
    }
  `)
  const cleanup = diagnostics.filter(item => item.code === 'react-policy(effect-cleanup)')
  assert.equal(cleanup.length, 8)
  assert.equal(cleanup.filter(item => item.message.includes('event listener')).length, 4)
  assert.ok(diagnostics.some(item => item.code === 'react-policy(no-async-effect-callback)'))
})

test('matching cleanup, an abort signal and a named teardown are accepted', () => {
  const diagnostics = lint(`
    import { useEffect } from 'react'
    export function Demo() {
      useEffect(() => {
        const handler = () => { setTimeout(() => {}, 1) }
        const controller = new AbortController()
        window.addEventListener('resize', handler, { capture: true, passive: true })
        window.addEventListener('focus', handler, { signal: controller.signal })
        const interval = window.setInterval(handler, 100)
        const timeout = setTimeout(handler, 10)
        const frame = requestAnimationFrame(handler)
        const observer = new ResizeObserver(handler)
        observer.observe(document.body)
        const url = URL.createObjectURL(new Blob())
        function cleanup() {
          window.removeEventListener("resize", handler, true)
          controller.abort()
          clearInterval(interval)
          clearTimeout(timeout)
          window.cancelAnimationFrame(frame)
          observer.disconnect()
          URL.revokeObjectURL(url)
        }
        return cleanup
      }, [])
      return null
    }
  `, 0)
  assert.ok(diagnostics.every(item => !item.code.startsWith('react-policy(')))
})

test('doctor catches raw DOM HTML and unstable keys, but not boolean JSX conditions', () => {
  const diagnostics = lint(`
    document.body['innerHTML'] = '<b>x</b>'
    export function Example({ items }: { items: number[] }) {
      return <div key={Math.random()}>{items.length && <span />}{items.length > 0 && <span />}</div>
    }
  `)
  const codes = diagnostics.map(item => item.code).filter(code => code.startsWith('react-policy(')).sort()
  assert.deepEqual(codes, ['react-policy(no-numeric-jsx-condition)', 'react-policy(no-random-key)', 'react-policy(no-unsafe-html)'])
})

test('doctor recognizes the shared Input but still flags a disconnected label', () => {
  const diagnostics = lint(`
    import { Input } from '@/components/ui/input'
    export function Example() {
      return <><label>Email<Input /></label><label>Not connected</label></>
    }
  `, 0)
  assert.equal(diagnostics.filter(item => item.code === 'jsx-a11y(label-has-associated-control)').length, 1)
})
