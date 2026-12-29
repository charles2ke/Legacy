// Turns off two-step sign-in for someone who has lost both their phone and
// their recovery codes. Confirm who is asking before running it.
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/database.js';
import { audit, normalizeEmail } from '../src/helpers.js';

const email = normalizeEmail(process.argv[2]);
if (!email) throw new Error('Pass the email address of the account');

const config = loadConfig();
const database = await openDatabase(config.databasePath);
try {
  const reset = await database.transaction(async (transaction) => {
    const user = await transaction.get('SELECT id FROM users WHERE email = ?', [email]);
    if (!user) throw new Error('No such account');
    await transaction.run('DELETE FROM recovery_codes WHERE user_id = ?', [user.id]);
    const { changes } = await transaction.run('DELETE FROM two_factor WHERE user_id = ?', [user.id]);
    if (changes) await audit(transaction, user.id, null, 'account.two_factor_reset_by_operator');
    return changes > 0;
  });
  console.log(reset ? 'Two-step sign-in is off for that account' : 'Two-step sign-in was not on');
} finally {
  await database.close();
}
