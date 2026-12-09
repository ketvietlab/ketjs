import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createMirror, defineStore } from '@ketvietlab/ketjs-view'
import type { Mirror } from '@ketvietlab/ketjs-view'
import { createMirror as subpathMirror } from '@ketvietlab/ketjs-view/mirror'
import { defineStore as subpathStore } from '@ketvietlab/ketjs-view/store'

test('the root entry point exports the store and mirror runtimes', () => {
  assert.equal(createMirror, subpathMirror)
  assert.equal(defineStore, subpathStore)
  const mirror: Mirror = createMirror()
  assert.equal(typeof mirror.read, 'function')
})
