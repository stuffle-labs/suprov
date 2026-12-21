#!/usr/bin/env node
// After `npm install` in the clone: say exactly what to run next. Prints only; never builds or runs anything.
if (process.env.npm_config_global === 'true' || process.env.CI) process.exit(0);
const lines = [
  '',
  '  suprov is installed. Next, from this folder:',
  '',
  '    ./suprov init      pick providers, paste keys, test them live   (or: npm run suprov -- init)',
  '    ./suprov start     serve http://127.0.0.1:8787 and the dashboard  (or: npm start)',
  '    ./suprov token     print the base URL and access token           (or: npm run -s token)',
  '',
  '  Want `suprov` anywhere? npm link -w suprov (optional).',
  '',
];
process.stdout.write(lines.join('\n') + '\n');
