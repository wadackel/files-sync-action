import * as core from '@actions/core';
import * as openpgp from 'openpgp';
import type { Inputs } from './inputs.js';

export type CommitSignature = {
  username: string;
  email: string;
  /** The key, already read and decrypted, so that each commit only signs. */
  privateKey: openpgp.PrivateKey;
};

export type SigningInputs = Pick<Inputs, 'gpg_username' | 'gpg_email' | 'gpg_private_key' | 'gpg_passphrase'>;

/** A signing input is missing or wrong. The message names the input at fault. */
export class SigningInputError extends Error {
  override name = 'SigningInputError';

  // The message already names the input, so it is logged without the class name.
  override toString(): string {
    return this.message;
  }
}

// The log is masked line by line, so a multi-line value is only hidden when
// each of its lines is registered as a secret too.
const mask = (value: string) => {
  core.setSecret(value);
  for (const line of value.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed !== '' && trimmed !== value) {
      core.setSecret(trimmed);
    }
  }
};

const quoteList = (names: string[]) => names.map((n) => `"${n}"`).join(', ');

/**
 * Reads the signing inputs, before any repository is touched. Returns null
 * when none of them is set. Otherwise reads and decrypts the key, checks that
 * it can sign and that `gpg_email` is one of its emails, and throws a
 * `SigningInputError` naming the input at fault when any of this fails. The
 * key and the passphrase are masked in the log first.
 */
export const loadCommitSignature = async (inputs: SigningInputs): Promise<CommitSignature | null> => {
  const { gpg_username: username, gpg_email: email, gpg_private_key: armoredKey, gpg_passphrase: passphrase } = inputs;

  if (armoredKey !== null) mask(armoredKey);
  if (passphrase !== null) mask(passphrase);

  if (username === null && email === null && armoredKey === null && passphrase === null) {
    return null;
  }

  if (username === null || email === null || armoredKey === null) {
    const missing = Object.entries({ gpg_username: username, gpg_email: email, gpg_private_key: armoredKey })
      .filter(([, value]) => value === null)
      .map(([name]) => name);
    throw new SigningInputError(
      `To sign commits, set "gpg_username", "gpg_email" and "gpg_private_key". Missing: ${quoteList(missing)}.`,
    );
  }

  let privateKey: openpgp.PrivateKey;
  try {
    privateKey = await openpgp.readPrivateKey({ armoredKey });
  } catch (e) {
    throw new SigningInputError('"gpg_private_key" is not an ASCII-armored OpenPGP private key.', { cause: e });
  }

  // isDecrypted is true when any of the key's secret packets is decrypted.
  if (!privateKey.isDecrypted()) {
    if (passphrase === null) {
      throw new SigningInputError('The key in "gpg_private_key" is encrypted: set its passphrase in "gpg_passphrase".');
    }
    try {
      privateKey = await openpgp.decryptKey({ privateKey, passphrase });
    } catch (e) {
      throw new SigningInputError('"gpg_passphrase" does not decrypt the key in "gpg_private_key".', { cause: e });
    }
  } else if (passphrase !== null) {
    core.warning('"gpg_passphrase" was ignored, because the key in "gpg_private_key" is not encrypted.');
  }

  // A trial signature, verified with the key's public part, catches what a
  // commit would otherwise fail on or GitHub would not verify: an expired or
  // revoked key, no signing subkey, or secret material that does not match.
  try {
    const message = await openpgp.createMessage({ text: 'files-sync-action' });
    const signature = await openpgp.readSignature({
      armoredSignature: await openpgp.sign({ message, signingKeys: [privateKey], detached: true }),
    });
    const { signatures } = await openpgp.verify({ message, signature, verificationKeys: [privateKey.toPublic()] });
    for (const s of signatures) await s.verified;
  } catch (e) {
    throw new SigningInputError('The key in "gpg_private_key" cannot sign.', { cause: e });
  }

  // A revoked or expired user ID no longer vouches for its email.
  const valid = await Promise.all(
    privateKey.users.map((u) =>
      u.verify().then(
        () => true,
        () => false,
      ),
    ),
  );
  const keyEmails = privateKey.users.flatMap((u, i) => (valid[i] && u.userID?.email ? [u.userID.email] : []));
  // Compared without case, so that this check never stops an email GitHub may
  // accept; GitHub still verifies each commit, and a mismatch fails it there.
  if (!keyEmails.some((e) => e.toLowerCase() === email.toLowerCase())) {
    throw new SigningInputError(
      `"gpg_email" (${email}) is not one of the emails of the key in "gpg_private_key": ${keyEmails.join(', ') || 'the key has none'}.`,
    );
  }

  return { username, email, privateKey };
};

// Builds the author, committer and signature fields of a signed commit.
// The signed payload must match, byte for byte, the commit object GitHub
// assembles from these fields, so both are built from the same values.
export const buildCommitSignature = async (sign: CommitSignature, tree: string, parent: string, message: string) => {
  const now = Date.now();
  const identity = `${sign.username} <${sign.email}> ${Math.floor(now / 1000)} +0000`;
  const payload = await openpgp.createMessage({
    text: [`tree ${tree}`, `parent ${parent}`, `author ${identity}`, `committer ${identity}`, '', message].join('\n'),
  });

  const signature = await openpgp.sign({
    message: payload,
    signingKeys: [sign.privateKey],
    detached: true,
  });

  const date = new Date(now).toISOString();
  return {
    author: { name: sign.username, email: sign.email, date },
    committer: { name: sign.username, email: sign.email, date },
    signature: signature.toString(),
  };
};
