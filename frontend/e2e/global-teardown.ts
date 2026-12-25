import { rmSync } from 'node:fs'
import { E2E_DATA_DIR } from './data-dir'

export default function globalTeardown() {
  rmSync(E2E_DATA_DIR, { recursive: true, force: true })
}
