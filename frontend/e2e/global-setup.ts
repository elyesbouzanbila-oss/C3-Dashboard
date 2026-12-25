import { mkdirSync, rmSync } from 'node:fs'
import { E2E_DATA_DIR } from './data-dir'

export default function globalSetup() {
  rmSync(E2E_DATA_DIR, { recursive: true, force: true })
  mkdirSync(E2E_DATA_DIR, { recursive: true })
}
