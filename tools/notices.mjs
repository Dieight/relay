import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const libraries = [
  'react',
  'react-dom',
  'scheduler',
  'lucide-react',
  'ws',
  '@fontsource-variable/inter',
  '@fontsource-variable/space-grotesk',
]
const notices = libraries.map(name => {
  const dir = join('node_modules', name)
  const { version } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  const license = readFileSync(join(dir, 'LICENSE'), 'utf8').trim()
  return name + ' ' + version + '\n\n' + license
})
writeFileSync('dist/third-party-notices.txt', notices.join('\n\n' + '-'.repeat(72) + '\n\n') + '\n')
