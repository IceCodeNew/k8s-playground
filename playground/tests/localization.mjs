import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';

const baseURL = process.env.PLAYGROUND_TEST_URL ?? 'http://127.0.0.1:3100';
let browser;
before(async () => { browser = await chromium.launch(); });
after(async () => { await browser?.close(); });

async function withPage(locale, check) {
  const page = await browser.newPage({ locale, baseURL });
  page.setDefaultTimeout(5000);
  try {
    await page.goto('/');
    await check(page);
  } finally {
    await page.close();
  }
}

async function expectLanguage(page, locale) {
  await page.locator(`html[lang="${locale}"]`).waitFor({ state: 'attached' });
}

test('a new visitor with a Simplified Chinese browser preference sees Chinese', async () => {
  await withPage('zh-CN', async (page) => {
    await expectLanguage(page, 'zh-CN');
    await page.getByRole('link', { name: '关于此实验平台', exact: true }).waitFor();
  });
});

test('the selected language persists across pages and reloads', async () => {
  await withPage('ja-JP', async (page) => {
    await expectLanguage(page, 'ja');
    await page.getByRole('button', { name: '简体中文', exact: true }).click();
    await expectLanguage(page, 'zh-CN');
    await page.getByRole('link', { name: '污点和容忍度', exact: true }).click();
    await page.getByRole('main').getByText(/污点/, { exact: false }).first().waitFor();
    await page.reload();
    await expectLanguage(page, 'zh-CN');
    await page.getByRole('button', { name: 'English', exact: true }).click();
    await page.getByRole('link', { name: 'Taints and tolerations', exact: true }).waitFor();
    await expectLanguage(page, 'en');
  });
});

test('Chinese labels use the official namespace term', async () => {
  await withPage('zh-CN', async (page) => {
    await page.getByRole('button', { name: '清理 demo 命名空间', exact: true }).waitFor();
    await page.getByRole('link', { name: '资源浏览器', exact: true }).click();
    await page.getByText('命名空间', { exact: true }).first().waitFor();
  });
});

test('Chinese JWT view keeps the RFC 7519 claim names that appear in the payload', async () => {
  const created = await fetch(`${baseURL}/api/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      method: 'POST',
      url: 'https://127.0.0.1:6443/api/v1/namespaces/demo/serviceaccounts',
      headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name: 'reader' } }),
    }),
  });
  assert.ok([201, 409].includes((await created.json()).response.status));
  await withPage('zh-CN', async (page) => {
    await page.goto('/access/rbac');
    await page.getByRole('button', { name: '签发（POST） ▶', exact: true }).click();
    const subject = page.getByRole('row').filter({ has: page.getByRole('cell', { name: 'sub', exact: true }) });
    await subject.getByRole('cell', { name: /^Subject：/ }).waitFor();
    await page.getByText('Payload（claims）', { exact: true }).waitFor();
  });
});

test('Playground API messages follow the requested language', async () => {
  for (const [language, message] of [
    ['en', /Requests may only go to the kube-apiserver/],
    ['zh-CN', /请求只能发送到 kube-apiserver/],
  ]) {
    const response = await fetch(`${baseURL}/api/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-playground-lang': language },
      body: '{}',
    });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, message);
  }
});
