import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server.js';

const upstream = setupServer();
const connections: { client: Client; server: ReturnType<typeof createServer> }[] = [];
const requests: { method: string; url: URL; body?: FormData }[] = [];
const app = 'https://aimharder.com/aplic/apiExternal';
const token = (n = 1) => `42|${Math.floor(Date.now() / 1000) + 90 * 86_400}|${String(n).repeat(32).slice(0, 32)}`;
let issued = 0;
// The last token the simulated login issued; compared as issued, so a second boundary cannot change it.
let issuedToken = '';
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid' }).format(new Date());
const months = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
const spanish = (date: string) => `${Number(date.slice(8))} de ${months[Number(date.slice(5, 7)) - 1]} de ${date.slice(0, 4)}`;
const session = (extra: Record<string, unknown> = {}) => ({ id: 840420, classId: 10, className: 'CROSS', time: '14:00 - 15:00', ocupation: 2, limit: 14, coachName: 'Sample Coach', ...extra });

beforeAll(() => upstream.listen({ onUnhandledFrame: 'error' }));
beforeEach(() => {
  requests.length = 0; issued = 0; issuedToken = '';
  upstream.use(
    http.post('https://login.aimharder.es/api/login', () => HttpResponse.json({ data: { userData: { id: 42 }, auth: { authOK: true } } },
      { headers: { 'Set-Cookie': 'amhrdrauth=synthetic-cookie; Domain=.aimharder.es; Path=/' } })),
    http.get('https://aimharder.es/api/whoami', () => HttpResponse.json({ data: [{ id: 42, roles: [{ role: 'client', boid: 200, gym: 'Sample Gym', centre_url: 'sample-gym.aimharder.es' }] }] })),
    http.get(`${app}/bookings`, () => HttpResponse.json({ bookings: [session(), session({ id: 840421, time: '18:00 - 19:00', coachName: null })] })),
    http.get(`${app}/exercise/18/42/:token`, () => HttpResponse.json({ id: 18, name: 'Bench Press', chartUserId: 42,
      chartData1RM: [], chartData3RM: [], chartData5RM: [], chartData10RM: [], chartDataWOD: [], history: [] })),
    http.get(`${app}/login`, ({ request }) => {
      const params = new URL(request.url).searchParams;
      expect(params.get('mail')).toBe('account@example.invalid');
      if (params.get('pw') !== 'synthetic-password') return HttpResponse.json({ error: 'Correo electrónico y/o contraseña incorrecto' });
      issued++;
      issuedToken = token(issued);
      return HttpResponse.json({ cookie: issuedToken, userId: 42, clientBoxes: [] });
    }),
    http.get(`${app}/classAthleteBookings`, ({ request }) => {
      const params = new URL(request.url).searchParams;
      expect(params.get('token')).toBe(issuedToken);
      expect([params.get('hcid'), params.get('box')]).toEqual(['840420', '200']);
      return HttpResponse.json({ athletes: [{ id: 1, usid: 42, name: 'Account Holder', pic: 'https://example.invalid/a.jpg', state: 1, insignias: null },
        { id: 2, usid: 77, name: 'Training Partner', pic: 'https://example.invalid/b.jpg', state: 1, insignias: null },
        { id: 3, usid: 88, name: 'No Picture', pic: 'javascript:alert(1)', state: 1, insignias: null }] });
    }),
  );
});
upstream.events.on('request:start', async ({ request }) => {
  const entry: { method: string; url: URL; body?: FormData } = { method: request.method, url: new URL(request.url) };
  requests.push(entry);
  if (request.method === 'POST' && entry.url.pathname.endsWith('/activity')) entry.body = await request.clone().formData();
});
afterEach(async () => {
  for (const { client, server } of connections.splice(0)) { await client.close(); await server.close(); }
  upstream.resetHandlers();
});
afterAll(() => upstream.close());

async function connect(extra: Record<string, string> = {}) {
  const server = createServer({ AIMHARDER_USERNAME: 'account@example.invalid', AIMHARDER_PASSWORD: 'synthetic-password',
    AIMHARDER_TIME_ZONE: 'Europe/Madrid', ...extra });
  const client = new Client({ name: 'app-api-test', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  connections.push({ client, server });
  await server.connect(b); await client.connect(a);
  return client;
}
const appCalls = (path: string) => requests.filter(r => r.url.origin === 'https://aimharder.com' && r.url.pathname === `/aplic/apiExternal/${path}`);
type Participants = { status: string; session: { coach: string | null; occupancy: number } | null; participants: { userId: number; name: string; sourceState: number | null; photoUrl: string | null; friendName?: string }[] };

test('lists participants of one exact session through one app login, with their public HTTPS pictures', async () => {
  const client = await connect();
  for (let i = 0; i < 2; i++) {
    const result = await client.callTool({ name: 'get_class_participants', arguments: { date: '2026-11-05', className: 'CROSS', startTime: '14:00' } });
    expect(result.isError).not.toBe(true);
    const content = result.structuredContent as Participants;
    expect(content).toMatchObject({ status: 'available', session: { coach: 'Sample Coach', occupancy: 2 } });
    expect(content.participants).toEqual([
      { userId: 42, name: 'Account Holder', sourceState: 1, photoUrl: 'https://example.invalid/a.jpg' },
      { userId: 77, name: 'Training Partner', sourceState: 1, photoUrl: 'https://example.invalid/b.jpg' },
      { userId: 88, name: 'No Picture', sourceState: 1, photoUrl: null },
    ]);
    expect(JSON.stringify(result)).not.toContain('insignias');
  }
  expect(appCalls('login')).toHaveLength(1);
});

test('reports missing sessions without requesting participants', async () => {
  const result = await (await connect()).callTool({ name: 'get_class_participants', arguments: { date: '2026-11-05', className: 'CROSS', startTime: '07:00' } });
  expect(result.structuredContent).toMatchObject({ status: 'missing', session: null, participants: [] });
  expect(appCalls('classAthleteBookings')).toHaveLength(0);
});

test('signs in again once when the app answers logout', async () => {
  let calls = 0;
  upstream.use(http.get(`${app}/classAthleteBookings`, () => (++calls === 1 ? HttpResponse.json({ logout: 1 }) : HttpResponse.json({ athletes: [] }))));
  const result = await (await connect()).callTool({ name: 'get_class_participants', arguments: { date: '2026-11-05', className: 'CROSS', startTime: '14:00' } });
  expect(result.structuredContent).toMatchObject({ status: 'available', participants: [] });
  expect(appCalls('login')).toHaveLength(2);
});

test('stops when the app account differs from the web account, and never exposes credentials', async () => {
  upstream.use(
    http.get(`${app}/login`, () => HttpResponse.json({ cookie: `99|${Math.floor(Date.now() / 1000) + 86_400}|${'a'.repeat(32)}`, userId: 99 })),
    http.get(`${app}/classAthleteBookings`, () => HttpResponse.json({ athletes: [] })),
  );
  const result = await (await connect()).callTool({ name: 'get_class_participants', arguments: { date: '2026-11-05', className: 'CROSS', startTime: '14:00' } });
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).toContain('IDENTITY_MISMATCH');
  expect(JSON.stringify(result)).not.toMatch(/synthetic-password|account@example/);
});

test('reports a failed app login as an authentication error', async () => {
  upstream.use(http.get(`${app}/login`, () => HttpResponse.json({ error: 'Correo electrónico y/o contraseña incorrecto' })));
  const result = await (await connect()).callTool({ name: 'get_class_participants', arguments: { date: '2026-11-05', className: 'CROSS', startTime: '14:00' } });
  expect(JSON.stringify(result)).toContain('AUTHENTICATION_FAILED');
});

test('previews an exercise result without writing, then saves it once after confirmation', async () => {
  upstream.use(
    http.post(`${app}/activity`, () => HttpResponse.text(Buffer.from(JSON.stringify({ errors: [], errorWODsID: [], errorWODsType: [], errorEjerID: [], id: '555' })).toString('base64'))),
    http.get(`${app}/activity/workout`, ({ request }) => {
      expect(new URL(request.url).searchParams.get('SEID')).toBe('555');
      return HttpResponse.json({ userId: 42, recordDate: spanish(today), ejerRate: [{ ejerId: 18, valor1: ['6', '6', '6', '6', '6'], valor2: '62.5' }] });
    }),
  );
  const client = await connect();
  const preview = await client.callTool({ name: 'prepare_exercise_result', arguments: { exerciseId: 18, date: today, sets: 5, reps: 6, loadKg: 62.5 } });
  expect(preview.isError).not.toBe(true);
  expect(preview.structuredContent).toMatchObject({ status: 'ready', exercise: { sourceExerciseId: 18, name: 'Bench Press' }, sets: 5, reps: 6, loadKg: 62.5, latest1RM: null, writeConfirmationRequired: true });
  expect(appCalls('activity')).toHaveLength(0);
  const reference = (preview.structuredContent as { actionReference: string }).actionReference;

  const unconfirmed = await client.callTool({ name: 'execute_exercise_result', arguments: { actionReference: reference } });
  expect(unconfirmed.isError).toBe(true);
  expect(appCalls('activity')).toHaveLength(0);

  const saved = await client.callTool({ name: 'execute_exercise_result', arguments: { actionReference: reference, confirmed: true } });
  expect(saved.structuredContent).toMatchObject({ status: 'confirmed', activityId: 555 });
  const [post] = appCalls('activity');
  const form = post!.body!;
  expect(form.get('selectedDate')).toBe(today.replaceAll('-', ''));
  expect(form.get('boxLocation')).toBe('');
  expect(JSON.parse(String(form.get('ejerRate')))).toEqual([expect.objectContaining({ ejerId: 18, ejerName: 'Bench Press', formaReg: 4, valor1: ['6', '6', '6', '6', '6'], valor2: '62.5', tipoud: 0 })]);
  expect(JSON.parse(String(form.get('TIPOWODs')))).toEqual([expect.objectContaining({ type: 6, sstipo: 1, deleted: false })]);
  expect(form.get('token')).toBe(issuedToken);

  const reused = await client.callTool({ name: 'execute_exercise_result', arguments: { actionReference: reference, confirmed: true } });
  expect(JSON.stringify(reused)).toContain('EXERCISE_RESULT_REFERENCE_INVALID');
  expect(appCalls('activity')).toHaveLength(1);
});

test('reports rejected and unreadable saves without retrying', async () => {
  let responses = [JSON.stringify({ errors: ['bad'], id: '0' }), 'not json'];
  upstream.use(http.post(`${app}/activity`, () => HttpResponse.text(responses.shift()!)));
  const client = await connect();
  for (const expected of ['rejected', 'uncertain']) {
    const preview = await client.callTool({ name: 'prepare_exercise_result', arguments: { exerciseId: 18, date: today, sets: 3, reps: 5, loadKg: 80 } });
    const reference = (preview.structuredContent as { actionReference: string }).actionReference;
    const result = await client.callTool({ name: 'execute_exercise_result', arguments: { actionReference: reference, confirmed: true } });
    expect(result.structuredContent).toMatchObject({ status: expected, activityId: null });
  }
  expect(appCalls('activity')).toHaveLength(2);
  responses = [];
});

test('a save whose request fails is reported as uncertain, sent once and never retried', async () => {
  upstream.use(http.post(`${app}/activity`, () => new HttpResponse(null, { status: 403 })));
  const client = await connect();
  const preview = await client.callTool({ name: 'prepare_exercise_result', arguments: { exerciseId: 18, date: today, sets: 3, reps: 5, loadKg: 80 } });
  const reference = (preview.structuredContent as { actionReference: string }).actionReference;
  const result = await client.callTool({ name: 'execute_exercise_result', arguments: { actionReference: reference, confirmed: true } });
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toMatchObject({ status: 'uncertain', activityId: null });
  expect(appCalls('activity')).toHaveLength(1);
});

test('rejects future dates and invalid loads before any request', async () => {
  const client = await connect();
  for (const args of [{ exerciseId: 18, date: '2999-01-01', sets: 1, reps: 1, loadKg: 50 }, { exerciseId: 18, date: today, sets: 1, reps: 1, loadKg: 50.1 }]) {
    const result = await client.callTool({ name: 'prepare_exercise_result', arguments: args });
    expect(result.isError).toBe(true);
  }
  expect(appCalls('activity')).toHaveLength(0);
});

describe('saving a whole workout', () => {
  const args = { date: today, exercises: [
    { exerciseId: 18, sets: [{ reps: 6, loadKg: 50 }, { reps: 6, loadKg: 55 }] },
    { exerciseId: 18, sets: [{ reps: 8, loadKg: 40 }, { reps: 8, loadKg: 40 }] },
  ] };
  const rows = [{ ejerId: 18, valor1: ['6'], valor2: '50' }, { ejerId: 18, valor1: ['6'], valor2: '55' }, { ejerId: 18, valor1: ['8', '8'], valor2: '40' }];
  async function save(stored: object, extra: object = {}) {
    upstream.use(
      http.post(`${app}/activity`, () => HttpResponse.text(JSON.stringify({ errors: [], id: '556' }))),
      http.get(`${app}/activity/workout`, () => HttpResponse.json({ userId: 42, recordDate: spanish(today), ...stored })),
    );
    const client = await connect();
    const preview = await client.callTool({ name: 'prepare_workout_result', arguments: { ...args, ...extra } });
    expect(preview.isError).not.toBe(true);
    expect(appCalls('activity')).toHaveLength(0);
    const reference = (preview.structuredContent as { actionReference: string }).actionReference;
    return { preview, result: await client.callTool({ name: 'execute_workout_result', arguments: { actionReference: reference, confirmed: true } }) };
  }

  test('sends one activity with a row per run of equal sets, linked to no gym by default', async () => {
    const { preview, result } = await save({ ejerRate: rows });
    expect(preview.structuredContent).toMatchObject({ status: 'ready', linkedToGym: false });
    expect(result.structuredContent).toMatchObject({ status: 'confirmed', activityId: 556 });
    expect(appCalls('activity')).toHaveLength(1);
    const form = appCalls('activity')[0]!.body!;
    expect(form.get('boxLocation')).toBe('');
    expect(JSON.parse(String(form.get('ejerRate')))).toEqual(rows.map(row => expect.objectContaining(row)));
    expect(JSON.parse(String(form.get('TIPOWODs')))).toHaveLength(1);
  });

  test('links to the gym only when asked', async () => {
    await save({ ejerRate: rows }, { linkToGym: true });
    expect(appCalls('activity')[0]!.body!.get('boxLocation')).toBe('200');
  });

  test('is uncertain when the saved activity lacks a set', async () => {
    const { result } = await save({ ejerRate: rows.slice(1) });
    expect(result.structuredContent).toMatchObject({ status: 'uncertain', activityId: 556 });
    expect(appCalls('activity')).toHaveLength(1);
  });
});

describe('saving sets that differ or carry no load', () => {
  async function save(sets: object[], rows: object[]) {
    upstream.use(
      http.post(`${app}/activity`, () => HttpResponse.text(JSON.stringify({ errors: [], id: '558' }))),
      http.get(`${app}/activity/workout`, () => HttpResponse.json({ userId: 42, recordDate: spanish(today), ejerRate: rows })),
    );
    const client = await connect();
    const preview = await client.callTool({ name: 'prepare_workout_result', arguments: { date: today, exercises: [{ exerciseId: 18, sets }] } });
    expect(preview.structuredContent).toMatchObject({ status: 'ready', exercises: [{ sets }] });
    const reference = (preview.structuredContent as { actionReference: string }).actionReference;
    const result = await client.callTool({ name: 'execute_workout_result', arguments: { actionReference: reference, confirmed: true } });
    return { result, sent: JSON.parse(String(appCalls('activity')[0]!.body!.get('ejerRate'))) as unknown[] };
  }

  test('starts a new row when the repetitions change at the same load', async () => {
    const rows = [['10'], ['8', '8'], ['7']].map(valor1 => ({ ejerId: 18, formaReg: 4, valor1, valor2: '10', tipoud: 0 }));
    const { result, sent } = await save([10, 8, 8, 7].map(reps => ({ reps, loadKg: 10 })), rows);
    expect(sent).toEqual(rows.map(row => expect.objectContaining(row)));
    expect(result.structuredContent).toMatchObject({ status: 'confirmed', activityId: 558 });
  });

  test('starts a new row when the seconds change', async () => {
    const rows = [['40'], ['30']].map(valor1 => ({ ejerId: 18, formaReg: 1, valor1, valor2: null, tipoud: null }));
    const { sent } = await save([{ seconds: 40 }, { seconds: 30 }], rows);
    expect(sent).toEqual(rows.map(row => expect.objectContaining(row)));
  });

  const unloaded = [
    { ejerId: 18, formaReg: 3, valor1: ['15', '15'], valor2: null, tipoud: null },
    { ejerId: 18, formaReg: 4, valor1: ['15'], valor2: '5', tipoud: 0 },
  ];
  const unloadedSets = [{ reps: 15 }, { reps: 15 }, { reps: 15, loadKg: 5 }];

  test('sends repetitions with no load apart from loaded ones', async () => {
    const { result, sent } = await save(unloadedSets, unloaded);
    expect(sent).toEqual(unloaded.map(row => expect.objectContaining(row)));
    expect(result.structuredContent).toMatchObject({ status: 'confirmed', activityId: 558 });
  });

  test('is uncertain when a row with no load comes back in another format', async () => {
    const { result } = await save(unloadedSets, [{ ...unloaded[0], formaReg: 4 }, unloaded[1]!]);
    expect(result.structuredContent).toMatchObject({ status: 'uncertain', activityId: 558 });
  });
});

describe('saving timed sets', () => {
  const args = { date: today, exercises: [{ exerciseId: 18, sets: [{ reps: 6, loadKg: 50 }, { seconds: 30 }, { seconds: 30 }] }] };
  const rows = [
    { ejerId: 18, formaReg: 4, valor1: ['6'], valor2: '50', tipoud: 0 },
    { ejerId: 18, formaReg: 1, valor1: ['30', '30'], valor2: null, tipoud: null },
  ];
  async function save(stored: object) {
    upstream.use(
      http.post(`${app}/activity`, () => HttpResponse.text(JSON.stringify({ errors: [], id: '557' }))),
      http.get(`${app}/activity/workout`, () => HttpResponse.json({ userId: 42, recordDate: spanish(today), ...stored })),
    );
    const client = await connect();
    const preview = await client.callTool({ name: 'prepare_workout_result', arguments: args });
    expect(preview.structuredContent).toMatchObject({ status: 'ready', exercises: [{ sets: args.exercises[0]!.sets }] });
    const reference = (preview.structuredContent as { actionReference: string }).actionReference;
    return client.callTool({ name: 'execute_workout_result', arguments: { actionReference: reference, confirmed: true } });
  }

  test('sends seconds as their own row without a load', async () => {
    const result = await save({ ejerRate: rows });
    expect(result.structuredContent).toMatchObject({ status: 'confirmed', activityId: 557 });
    expect(JSON.parse(String(appCalls('activity')[0]!.body!.get('ejerRate')))).toEqual(rows.map(row => expect.objectContaining(row)));
  });

  test('is uncertain when the saved row does not come back as timed', async () => {
    const result = await save({ ejerRate: [rows[0], { ...rows[1], formaReg: 4 }] });
    expect(result.structuredContent).toMatchObject({ status: 'uncertain', activityId: 557 });
  });

  test('rejects a set that mixes seconds with repetitions or a load', async () => {
    const client = await connect();
    for (const set of [{ seconds: 30, loadKg: 10 }, { seconds: 30, reps: 8 }]) {
      const preview = await client.callTool({ name: 'prepare_workout_result', arguments: { date: today, exercises: [{ exerciseId: 18, sets: [set] }] } });
      expect(preview.isError).toBe(true);
    }
    expect(appCalls('activity')).toHaveLength(0);
  });
});

describe('deleting an own activity', () => {
  let calendarIds: number[] = [];
  const detail = (id: number) => ({ userId: 42, boxId: 200, recordDate: spanish(today), publishDate: null,
    TIPOWODs: [{ type: 6, deleted: false, notes: null }], ejerRate: [{ ejerName: 'Back Squat', ejerId: 64, tipoWOD: 0, valor1: ['1'], valor2: '90', formaReg: 4, tipoud: 0 }], id });
  beforeEach(() => {
    calendarIds = [555];
    upstream.use(
      http.get('https://aimharder.es/api/activityCalendar', () => HttpResponse.json({ workouts: calendarIds.length ? { [today]: { rates: { ids: calendarIds }, TIPOWODs: {} } } : [] })),
      http.get('https://aimharder.es/api/activity/workout', ({ request }) => HttpResponse.json(detail(Number(new URL(request.url).searchParams.get('SEID'))))),
      http.post(`${app}/activity/555/:token`, ({ params }) => {
        expect(params.token).toBe(issuedToken);
        calendarIds = [];
        return new HttpResponse('', { status: 200 });
      }),
    );
  });
  const deletions = () => requests.filter(r => r.method === 'POST' && r.url.pathname.startsWith('/aplic/apiExternal/activity/555/'));

  test('previews the activity without writing, then deletes it once after confirmation', async () => {
    const client = await connect();
    const preview = await client.callTool({ name: 'prepare_exercise_result_deletion', arguments: { date: today, activityId: 555 } });
    expect(preview.structuredContent).toMatchObject({ status: 'ready', activityId: 555, exercises: [{ name: 'Back Squat', sourceExerciseId: 64, sets: ['1'], load: '90' }], writeConfirmationRequired: true });
    expect(deletions()).toHaveLength(0);
    const reference = (preview.structuredContent as { actionReference: string }).actionReference;
    const unconfirmed = await client.callTool({ name: 'execute_exercise_result_deletion', arguments: { actionReference: reference } });
    expect(unconfirmed.isError).toBe(true);
    const result = await client.callTool({ name: 'execute_exercise_result_deletion', arguments: { actionReference: reference, confirmed: true } });
    expect(result.structuredContent).toMatchObject({ status: 'confirmed', preview: { activityId: 555 } });
    expect(deletions()).toHaveLength(1);
  });

  test('can delete an activity that names no gym', async () => {
    upstream.use(http.get('https://aimharder.es/api/activity/workout', () => HttpResponse.json({ ...detail(555), boxId: undefined })));
    const preview = await (await connect()).callTool({ name: 'prepare_exercise_result_deletion', arguments: { date: today, activityId: 555 } });
    expect(preview.structuredContent).toMatchObject({ status: 'ready', activityId: 555 });
  });

  test('returns stale without sending when the activity is already gone, and missing for unknown IDs', async () => {
    const client = await connect();
    const preview = await client.callTool({ name: 'prepare_exercise_result_deletion', arguments: { date: today, activityId: 555 } });
    calendarIds = [];
    const reference = (preview.structuredContent as { actionReference: string }).actionReference;
    const result = await client.callTool({ name: 'execute_exercise_result_deletion', arguments: { actionReference: reference, confirmed: true } });
    expect(result.structuredContent).toMatchObject({ status: 'stale' });
    const missing = await client.callTool({ name: 'prepare_exercise_result_deletion', arguments: { date: today, activityId: 777 } });
    expect(missing.structuredContent).toMatchObject({ status: 'missing' });
    expect(deletions()).toHaveLength(0);
  });

  test('reports uncertain when the activity is still listed after the request', async () => {
    upstream.use(http.post(`${app}/activity/555/:token`, () => new HttpResponse('', { status: 200 })));
    const client = await connect();
    const preview = await client.callTool({ name: 'prepare_exercise_result_deletion', arguments: { date: today, activityId: 555 } });
    const reference = (preview.structuredContent as { actionReference: string }).actionReference;
    const result = await client.callTool({ name: 'execute_exercise_result_deletion', arguments: { actionReference: reference, confirmed: true } });
    expect(result.structuredContent).toMatchObject({ status: 'uncertain' });
    expect(deletions()).toHaveLength(1);
  });
});

describe('filtering participants to friends', () => {
  const participantsArgs = { date: '2026-11-05', className: 'CROSS', startTime: '14:00' };
  const friends = JSON.stringify({ 77: { name: 'Partner Nickname', photoUrl: 'https://example.invalid/old.jpg' } });
  type Filtered = Participants & { filter: string; totalParticipants: number; notices: string[] };

  test('returns only friends, named as the account holder knows them, without reading any followed list', async () => {
    const result = await (await connect({ AIMHARDER_FRIENDS: friends })).callTool({ name: 'get_class_participants', arguments: { ...participantsArgs, filter: 'friends' } });
    expect(result.isError).not.toBe(true);
    const content = result.structuredContent as Filtered;
    expect(content).toMatchObject({ status: 'available', filter: 'friends', totalParticipants: 3 });
    expect(content.participants).toEqual([{ userId: 77, name: 'Training Partner', friendName: 'Partner Nickname', sourceState: 1, photoUrl: 'https://example.invalid/b.jpg' }]);
    expect(content.notices.join(' ')).toContain('1 of 3 participants');
    expect(appCalls('user/list')).toHaveLength(0);
  });

  test('uses the configured default, and filter all still names friends', async () => {
    const client = await connect({ AIMHARDER_FRIENDS: friends, AIMHARDER_PARTICIPANTS_FILTER: 'friends' });
    const byDefault = await client.callTool({ name: 'get_class_participants', arguments: participantsArgs });
    expect((byDefault.structuredContent as Filtered).participants.map(p => p.userId)).toEqual([77]);
    const everyone = await client.callTool({ name: 'get_class_participants', arguments: { ...participantsArgs, filter: 'all' } });
    expect((everyone.structuredContent as Filtered).participants.map(p => [p.userId, p.friendName])).toEqual([[42, undefined], [77, 'Partner Nickname'], [88, undefined]]);
    const context = await client.callTool({ name: 'get_account_context', arguments: {} });
    expect(context.structuredContent).toMatchObject({ defaults: { friends: 1, participantsFilter: 'friends' } });
  });

  test('without configuration lists everyone', async () => {
    const result = await (await connect()).callTool({ name: 'get_class_participants', arguments: participantsArgs });
    expect(result.structuredContent).toMatchObject({ filter: 'all', totalParticipants: 3 });
  });

  test('rejects the removed following filter and invalid friends', async () => {
    const result = await (await connect()).callTool({ name: 'get_class_participants', arguments: { ...participantsArgs, filter: 'following' } });
    expect(result.isError).toBe(true);
    await expect(connect({ AIMHARDER_PARTICIPANTS_FILTER: 'following' })).rejects.toMatchObject({ code: 'INVALID_PARTICIPANTS_FILTER_CONFIGURATION' });
    for (const value of ['{"77":"Laura"}', '{"0":{"name":"Zero"}}', '{"77":{"name":""}}', '{"77":{"name":"Laura","photoUrl":"http://example.invalid/a.jpg"}}', 'not json']) {
      await expect(connect({ AIMHARDER_FRIENDS: value })).rejects.toMatchObject({ code: 'INVALID_FRIENDS_CONFIGURATION' });
    }
  });
});

