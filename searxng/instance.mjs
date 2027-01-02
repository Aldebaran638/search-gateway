// SearXNG's only discovery record is a loopback port, not an arbitrary remote URL.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSearxng } from 'search2ai/core';

export const home = path.join(os.homedir(), '.pi-mobile', 'searxng');
export const stateFile = path.join(home, 'instances.json');

export function instances() {
  if (!fs.existsSync(stateFile)) return {};
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  for (const item of [state.active, state.previous].filter(Boolean)) {
    if (!/^[a-f0-9]{64}$/.test(item.id) || !Number.isInteger(item.port) || item.port < 1024 || item.port > 65535) {
      throw Error('Invalid SearXNG instance');
    }
  }
  return state;
}

export async function healthy(instance, signal) {
  const response = await fetch(`http://127.0.0.1:${instance.port}/healthz`, { redirect: 'error', signal });
  if (!response.ok || (await response.text()).trim() !== 'OK') throw Error('SearXNG unavailable');
}

export async function search(instance, query, signal) {
  const provider = createSearxng({
    baseUrl: `http://127.0.0.1:${instance.port}`,
    language: /\p{Script=Han}/u.test(query) ? 'zh-CN' : 'en',
  });
  const rows = await provider.search(
    { query, maxResults: 12 },
    {
      signal,
      fetch: (url, init) => fetch(url, { ...init, signal, redirect: 'error' }),
    },
  );
  return rows
    .filter((row) => /^https?:\/\//.test(row.url) && row.url.length <= 4096)
    .map((row) => ({ url: row.url, title: row.title.slice(0, 240), snippet: (row.snippet ?? '').slice(0, 600) }));
}
