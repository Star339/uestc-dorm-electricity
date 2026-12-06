'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setTimeout: pause } = require('node:timers/promises');

const portal = 'https://online.uestc.edu.cn';
const stateRoot = process.env.OPENCLAW_STATE_DIR || path.join(os.homedir(), '.openclaw');
const privateDir = path.join(stateRoot, 'uestc-dorm-electricity-private');
const sessionFile = path.join(privateDir, 'portal-session');
const cookieName = 'cookie_vjuid_portal_login';

class QueryError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function portalCookie(input) {
  const raw = input.trim().replace(/^Cookie:[ \t]*/i, '');
  if (!raw || raw.length > 16000 || /[^\x20-\x7e]/.test(raw)) throw new QueryError('INVALID_INPUT', '��ͨ����׼�����ṩ�����Ż� Cookie��');
  const token = /^[A-Za-z0-9%._+\/=~-]+$/;
  if (/^[A-Za-z0-9%._+\/~-]+={0,2}$/.test(raw)) return raw;
  const values = raw.split(';').map((part) => part.trim()).filter((part) => part.startsWith(`${cookieName}=`));
  const value = values[0]?.slice(cookieName.length + 1);
  if (values.length !== 1 || !value || !token.test(value)) throw new QueryError('INVALID_INPUT', '����ȱ��Ψһ����Ч�����гɵ�Ự�ֶΡ�');
  return value;
}

function number(value) {
  if (typeof value === 'string' && /^[-+]?\d+(?:\.\d+)?$/.test(value.trim())) value = Number(value);
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function unpack(value) {
  if (typeof value !== 'string') return value;
  const line = value.trim();
  if (/^https?:\/\//i.test(line)) throw new QueryError('PORTAL_FALLBACK', '�Ż���ʱ��������ת��ַ�����Ժ����ԡ�');
  if (line.includes('ס����Ϣ������')) throw new QueryError('DORM_UNAVAILABLE', '�Ż�û�з���ס�ް���Ϣ����˶��Ż���ҳ�����ҿ�Ƭ��');
  try { return JSON.parse(line.replace(/^ʧ��\s*(?=[{\[])/u, '')); } catch { return null; }
}

function parseReading(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new QueryError('FORMAT_CHANGED', '�Ż��������޷�ʶ������ݸ�ʽ��');
  if (String(payload.e) === '401') throw new QueryError('LOGIN_REQUIRED', '�Ż���¼�ѹ��ڣ������µ�¼����±��ػỰ��');
  if (payload.e !== undefined && String(payload.e) !== '0') throw new QueryError('PORTAL_ERROR', 'ѧУ�Ż���δ������Ч������ݡ�');
  const data = unpack(Object.hasOwn(payload, 'd') ? payload.d : payload);
  if (!data || typeof data !== 'object') throw new QueryError('FORMAT_CHANGED', '�Ż�û�з��ؿ�ʶ��ĵ���ֶΡ�');
  if (data.retcode != null && String(data.retcode) !== '0') throw new QueryError('PORTAL_ERROR', '���ϵͳ��δ������Ч���ݡ�');
  const readings = [];
  function visit(value, depth = 0) {
    if (!value || typeof value !== 'object' || depth > 6) return;
    const balanceYuan = number(value.syje);
    const remainingKwh = number(value.sydl);
    if (balanceYuan !== undefined || remainingKwh !== undefined) {
      readings.push({ balanceYuan, remainingKwh });
      return;
    }
    for (const child of Object.values(value)) visit(child, depth + 1);
  }
  visit(data);
  if (readings.length === 1) return readings[0];
  if (readings.length > 1) throw new QueryError('AMBIGUOUS_ROOM', '�Ż����ض�����һ����������ʱ�޷�ȷ��Ҫ��ѯ��һ����');
  if (typeof data.url === 'string') throw new QueryError('PORTAL_FALLBACK', '�Ż���ʱ��������ת��ַ�����Ժ����ԡ�');
  throw new QueryError('NO_READING', '�Ż�û�з�����Ч��ʣ����������');
}

async function lookup(cookie, request = fetch, delay = pause) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await request(`${portal}/site/bedroom`, {
        method: 'GET',
        redirect: 'manual',
        headers: { Cookie: `${cookieName}=${cookie}`, Referer: `${portal}/page/`, Accept: 'application/json, text/plain, */*' },
        signal: AbortSignal.timeout(7000),
      }).catch(() => { throw new QueryError('NETWORK', '�޷�����ѧУ�Ż������Ժ����ԡ�'); });
      if (response.status === 401 || response.status >= 300 && response.status < 400) throw new QueryError('LOGIN_REQUIRED', '�Ż�Ҫ�����µ�¼������±��ػỰ��');
      if (!response.ok) throw new QueryError('PORTAL_HTTP', `ѧУ�Ż����� HTTP ${response.status}��`);
      const body = await response.json().catch(() => { throw new QueryError('FORMAT_CHANGED', '�Ż�û�з��� JSON�����������ȷ���Կɲ鿴��ѡ�'); });
      return { ...parseReading(body), queriedAt: new Date().toISOString() };
    } catch (error) {
      if (attempt === 2 || !['PORTAL_FALLBACK', 'DORM_UNAVAILABLE', 'NETWORK'].includes(error.code)) throw error;
      await delay(1200 * (attempt + 1));
    }
  }
}

async function main() {
  const [mode] = process.argv.slice(2);
  if (process.argv.length !== 3 || !['set-session', 'query'].includes(mode)) throw new QueryError('USAGE', '�÷� node electricity.cjs query �� set-session������׼���룩��');
  if (mode === 'set-session') {
    let input = '';
    for await (const chunk of process.stdin) {
      input += chunk;
      if (input.length > 17000) throw new QueryError('INVALID_INPUT', '�Ự���볬���������ȡ�');
    }
    const cookie = portalCookie(input);
    const result = await lookup(cookie);
    await fs.mkdir(privateDir, { recursive: true, mode: 0o700 });
    await fs.chmod(privateDir, 0o700);
    const temporary = path.join(privateDir, randomUUID());
    try {
      await fs.writeFile(temporary, cookie, { flag: 'wx', mode: 0o600 });
      await fs.rename(temporary, sessionFile);
    } finally {
      await fs.rm(temporary, { force: true });
    }
    console.log(JSON.stringify(result));
    return;
  }
  const cookie = await fs.readFile(sessionFile, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') throw new QueryError('LOGIN_REQUIRED', '�����ڱ����ն˱����ѵ�¼�����гɵ�Ự��');
    throw error;
  });
  console.log(JSON.stringify(await lookup(cookie)));
}

if (require.main === module) main().catch((error) => {
  console.error(JSON.stringify(error instanceof QueryError ? { error: error.code, message: error.message } : { error: 'LOCAL_ERROR', message: '��ѯ�ű������������д���' }));
  process.exitCode = 1;
});

module.exports = { lookup, parseReading, portalCookie };
