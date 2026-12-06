import * as core from '@actions/core';
import * as openpgp from 'openpgp';
import { beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { buildCommitSignature, loadCommitSignature, SigningInputError, type SigningInputs } from './signing.js';

vi.mock('@actions/core');

beforeEach(() => {
  vi.clearAllMocks();
});

const userIDs = [
  { name: 'bot', email: 'bot@example.com' },
  { name: 'bot', email: 'Bot.Second@Example.com' },
];

let plainKey: string;
let encryptedKey: string;
let publicKey: string;
let expiredKey: string;
let revokedUserIDKey: string;

beforeAll(async () => {
  const plain = await openpgp.generateKey({ type: 'ecc', curve: 'ed25519Legacy', userIDs, format: 'armored' });
  plainKey = plain.privateKey;
  publicKey = plain.publicKey;
  encryptedKey = (
    await openpgp.generateKey({ type: 'ecc', curve: 'ed25519Legacy', userIDs, passphrase: 'secret', format: 'armored' })
  ).privateKey;
  expiredKey = (
    await openpgp.generateKey({
      type: 'ecc',
      curve: 'ed25519Legacy',
      userIDs,
      date: new Date(Date.now() - 60_000),
      keyExpirationTime: 1,
      format: 'armored',
    })
  ).privateKey;
  // The second user ID revoked.
  const key = await openpgp.readPrivateKey({ armoredKey: plainKey });
  key.users[1] = await key.users[1]!.revoke(key.keyPacket as openpgp.SecretKeyPacket);
  revokedUserIDKey = key.armor();
});

const inputs = (overrides: Partial<SigningInputs> = {}): SigningInputs => ({
  gpg_username: 'bot',
  gpg_email: 'bot@example.com',
  gpg_private_key: plainKey,
  gpg_passphrase: null,
  ...overrides,
});

const failure = (params: SigningInputs) =>
  loadCommitSignature(params).then(
    () => {
      throw new Error('expected loadCommitSignature to fail');
    },
    (e: unknown) => e as SigningInputError,
  );

test('returns null without touching the log when no gpg input is set', async () => {
  const sign = await loadCommitSignature({
    gpg_username: null,
    gpg_email: null,
    gpg_private_key: null,
    gpg_passphrase: null,
  });

  expect(sign).toBeNull();
  expect(core.setSecret).not.toHaveBeenCalled();
  expect(core.warning).not.toHaveBeenCalled();
});

test.each([
  { set: { gpg_username: 'bot' }, missing: '"gpg_email", "gpg_private_key"' },
  { set: { gpg_username: 'bot', gpg_email: 'bot@example.com' }, missing: '"gpg_private_key"' },
  { set: { gpg_private_key: 'key', gpg_passphrase: 'secret' }, missing: '"gpg_username", "gpg_email"' },
  { set: { gpg_passphrase: 'secret' }, missing: '"gpg_username", "gpg_email", "gpg_private_key"' },
])('with only $set set, fails naming $missing', async ({ set, missing }) => {
  const error = await failure({
    gpg_username: null,
    gpg_email: null,
    gpg_private_key: null,
    gpg_passphrase: null,
    ...set,
  });

  expect(error).toBeInstanceOf(SigningInputError);
  expect(String(error)).toBe(
    `To sign commits, set "gpg_username", "gpg_email" and "gpg_private_key". Missing: ${missing}.`,
  );
});

test('masks the private key, each of its lines, and the passphrase, even when the inputs are rejected', async () => {
  await failure({ gpg_username: null, gpg_email: null, gpg_private_key: encryptedKey, gpg_passphrase: 'secret' });

  const masked = vi.mocked(core.setSecret).mock.calls.map(([v]) => v);
  expect(masked).toContain(encryptedKey);
  expect(masked).toContain('secret');
  for (const line of encryptedKey.split('\n').filter((l) => l.trim() !== '')) {
    expect(masked).toContain(line.trim());
  }
  expect(masked).not.toContain('');
});

test('signs with a key that has no passphrase', async () => {
  const sign = await loadCommitSignature(inputs());

  expect(sign).toMatchObject({ username: 'bot', email: 'bot@example.com' });
  expect(core.warning).not.toHaveBeenCalled();

  // The signature covers the commit object GitHub assembles from the returned fields.
  const fields = await buildCommitSignature(sign!, 'tree-sha', 'parent-sha', 'subject\n\nbody');
  const seconds = Math.floor(new Date(fields.committer.date).getTime() / 1000);
  const identity = `bot <bot@example.com> ${seconds} +0000`;
  const message = await openpgp.createMessage({
    text: [
      'tree tree-sha',
      'parent parent-sha',
      `author ${identity}`,
      `committer ${identity}`,
      '',
      'subject\n\nbody',
    ].join('\n'),
  });
  const { signatures } = await openpgp.verify({
    message,
    signature: await openpgp.readSignature({ armoredSignature: fields.signature }),
    verificationKeys: [await openpgp.readKey({ armoredKey: publicKey })],
  });
  await expect(signatures[0]!.verified).resolves.toBe(true);
});

test('ignores a passphrase given for a key that is not encrypted, with a warning', async () => {
  const sign = await loadCommitSignature(inputs({ gpg_passphrase: 'secret' }));

  expect(sign).not.toBeNull();
  expect(core.warning).toHaveBeenCalledWith(
    '"gpg_passphrase" was ignored, because the key in "gpg_private_key" is not encrypted.',
  );
});

test('decrypts an encrypted key with its passphrase', async () => {
  const sign = await loadCommitSignature(inputs({ gpg_private_key: encryptedKey, gpg_passphrase: 'secret' }));

  expect(sign!.privateKey.isDecrypted()).toBe(true);
  expect(core.warning).not.toHaveBeenCalled();
});

test('fails on an encrypted key without a passphrase', async () => {
  const error = await failure(inputs({ gpg_private_key: encryptedKey }));

  expect(String(error)).toBe('The key in "gpg_private_key" is encrypted: set its passphrase in "gpg_passphrase".');
});

test('fails naming "gpg_passphrase" when it does not decrypt the key', async () => {
  const error = await failure(inputs({ gpg_private_key: encryptedKey, gpg_passphrase: 'wrong' }));

  expect(String(error)).toBe('"gpg_passphrase" does not decrypt the key in "gpg_private_key".');
  expect(String(error.cause)).toMatch(/Incorrect key passphrase/);
});

test.each([
  { name: 'text that is not a key', key: () => 'not a key' },
  { name: 'a public key', key: () => publicKey },
])('fails naming "gpg_private_key" on $name', async ({ key }) => {
  const error = await failure(inputs({ gpg_private_key: key() }));

  expect(String(error)).toBe('"gpg_private_key" is not an ASCII-armored OpenPGP private key.');
  expect(error.cause).toBeInstanceOf(Error);
});

test('fails naming "gpg_private_key" on a key that cannot sign', async () => {
  const error = await failure(inputs({ gpg_private_key: expiredKey }));

  expect(String(error)).toBe('The key in "gpg_private_key" cannot sign.');
});

test('decrypts a key that encrypts only its signing subkey', async () => {
  const { privateKey: key } = await openpgp.generateKey({
    type: 'ecc',
    curve: 'ed25519Legacy',
    userIDs,
    subkeys: [{}, { sign: true }],
    format: 'object',
  });
  await (key.subkeys[1]!.keyPacket as openpgp.SecretSubkeyPacket).encrypt('secret');
  const armored = key.armor();

  const sign = await loadCommitSignature(inputs({ gpg_private_key: armored, gpg_passphrase: 'secret' }));
  expect(sign).not.toBeNull();
  expect(core.warning).not.toHaveBeenCalled();

  const error = await failure(inputs({ gpg_private_key: armored }));
  expect(String(error)).toBe('The key in "gpg_private_key" is encrypted: set its passphrase in "gpg_passphrase".');
});

test.each([{ passphrase: null }, { passphrase: 'secret' }])(
  'fails naming "gpg_private_key" on a key without secret material (passphrase: $passphrase)',
  async ({ passphrase }) => {
    const key = await openpgp.readPrivateKey({ armoredKey: plainKey });
    for (const { keyPacket } of key.getKeys()) {
      (keyPacket as openpgp.SecretKeyPacket).makeDummy();
    }

    const error = await failure(inputs({ gpg_private_key: key.armor(), gpg_passphrase: passphrase }));

    expect(String(error)).toBe('The key in "gpg_private_key" cannot sign.');
  },
);

test('fails naming "gpg_private_key" on a key whose secret material does not match its public part', async () => {
  // With RSA, a changed private exponent still signs; only verifying the signature shows it.
  const { privateKey: key } = await openpgp.generateKey({ type: 'rsa', rsaBits: 2048, userIDs, format: 'object' });
  const params = (key.keyPacket as openpgp.SecretKeyPacket).privateParams as { d: Uint8Array };
  params.d[params.d.length - 5]! ^= 0x01;

  const error = await failure(inputs({ gpg_private_key: key.armor() }));

  expect(String(error)).toBe('The key in "gpg_private_key" cannot sign.');
  expect(String(error.cause)).toMatch(/Signature verification failed/);
});

test('fails naming "gpg_email" when it is not one of the key emails', async () => {
  const error = await failure(inputs({ gpg_email: 'other@example.com' }));

  expect(String(error)).toBe(
    '"gpg_email" (other@example.com) is not one of the emails of the key in "gpg_private_key": bot@example.com, Bot.Second@Example.com.',
  );
});

test('accepts a "gpg_email" that differs from a key email only in case', async () => {
  const sign = await loadCommitSignature(inputs({ gpg_email: 'bot.second@example.com' }));

  expect(sign).toMatchObject({ email: 'bot.second@example.com' });
});

test('accepts a "gpg_email" whose user ID on the key is revoked, leaving the verdict to GitHub', async () => {
  const sign = await loadCommitSignature(
    inputs({ gpg_private_key: revokedUserIDKey, gpg_email: 'Bot.Second@Example.com' }),
  );

  expect(sign).toMatchObject({ email: 'Bot.Second@Example.com' });
});
