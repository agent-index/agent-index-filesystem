// Test fixture: a listener entry that stays alive but never binds the port
// ("no answer within 3 s" case in sign-in.test.js). Writes its pid beside the config.
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

if (process.env.AIFS_CONFIG_PATH) writeFileSync(join(dirname(process.env.AIFS_CONFIG_PATH), 'silent.pid'), String(process.pid));
setInterval(() => {}, 1000);
