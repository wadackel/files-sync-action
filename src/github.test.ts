import { expect, test } from 'vitest';
import { createGitHub } from './github.js';
import type { Inputs } from './inputs.js';

const inputsWith = (githubApiUrl: string): Inputs => ({
  github_token: 'token',
  github_api_url: githubApiUrl,
  config_file: '.github/files-sync-config.yaml',
  gpg_username: null,
  gpg_email: null,
  gpg_private_key: null,
  gpg_passphrase: null,
  continue_on_failure: 'false',
});

const errorOf = (url: string): string => {
  try {
    createGitHub(inputsWith(url));
  } catch (e) {
    return String(e);
  }
  throw new Error('expected createGitHub to throw');
};

test.each([
  'http://user:SECRETPW@ghe.test/api/v3',
  'https://user@ghe.test/api/v3',
  'https://:SECRETPW@ghe.test',
  // A password with an unencoded "/" parses as a host and a path, or not at all.
  'http://u:/SECRETPW@ghe.test/api/v3',
  'http://u:1234/SECRETPW@ghe.test/api/v3',
  'https://user:SECRET/PW@ghe.test/api/v3',
  'https://user:SECRETPW@ghe.test:99999',
  // Without a scheme, "user:" is read as the scheme and the password as the path.
  'user:SECRETPW@ghe.test/api/v3',
])('rejects a github_api_url with credentials, such as %s, without repeating them', (url) => {
  expect(errorOf(url)).toBe(
    'Error: github_api_url must not contain a user name or password ("user:password@"). Pass the token in github_token.',
  );
});

test.each(['not a url', 'ghe.test/api/v3', 'ftp://ghe.test/api/v3'])(
  'rejects a github_api_url that is not an http or https URL, such as %s',
  (url) => {
    expect(errorOf(url)).toBe('Error: github_api_url must be an http or https URL, such as "https://api.github.com".');
  },
);

test.each(['https://api.github.com', 'http://ghe.test/api/v3', 'HTTPS://ghe.test/api/v3'])(
  'accepts a github_api_url of %s',
  (url) => {
    expect(() => createGitHub(inputsWith(url))).not.toThrow();
  },
);
