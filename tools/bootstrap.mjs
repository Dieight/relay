import { exists, initialize, ownerHash } from '../client/vault.mjs'
import { relayOrigin } from '../client/config.mjs'
if (process.platform !== 'win32')
  throw Error('Windows DPAPI bootstrap only; use a generated owner token and its SHA-256 on other platforms.')
const origin = relayOrigin()
if (origin === 'https://relay.example.invalid')
  throw Error('Configure RELAY_ORIGIN to your instance before provisioning.')
initialize()
if (!exists('admin')) throw Error('Owner bootstrap did not complete')
console.log('Owner credential is stored in the instance-specific Windows DPAPI vault.')
console.log('Set this hash as the Worker OWNER_HASH secret: ' + ownerHash())
