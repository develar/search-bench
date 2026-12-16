import {expect, test} from 'bun:test'
import {fspLauncher, isFspArm} from '../lib/arms.mjs'

test('each FSP arm starts its own server with its own store', () => {
  const opts = {fsp: '/bin/fsp-server', 'fsp-data': '/s/fsp-data', accio: '/bin/accio', 'accio-fsp-home': '/s/accio-home-fsp'}
  expect(fspLauncher('fsp', opts)).toEqual({command: ['/bin/fsp-server'], env: {FSP_DATA_DIR: '/s/fsp-data'}, store: '/s/fsp-data'})
  expect(fspLauncher('accio-fsp', opts, {wrap: ['/usr/bin/time', '-l']})).toEqual({command: ['/usr/bin/time', '-l', '/bin/accio', 'fsp'], env: {ACCIO_HOME: '/s/accio-home-fsp'}, store: '/s/accio-home-fsp'})
  expect(() => fspLauncher('accio-fsp', {accio: 'accio'})).toThrow('--accio-fsp-home')
  expect(() => fspLauncher('accio-serve', opts)).toThrow('no FSP arm')
  expect(['fsp', 'accio-fsp', 'accio', 'accio-serve', 'fsp-mark'].map(isFspArm)).toEqual([true, true, false, false, false])
})
