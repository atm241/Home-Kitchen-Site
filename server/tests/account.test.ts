// Sign-up controls, signing out everywhere, data export and account deletion.
import { describe, it, expect, afterEach } from 'vitest';
import request from 'supertest';
import { DEFAULT_SUPPORT_URL } from '../src/config/deployment';
import pool from '../src/config/database';
import { app, signUp, createRecipe, uniqueEmail, PASSWORD } from './helpers';

const asToken = (token: string) => ({
  get: (url: string) => request(app).get(url).set('Authorization', `Bearer ${token}`),
  post: (url: string) => request(app).post(url).set('Authorization', `Bearer ${token}`),
});
const login = async (email: string, password = PASSWORD) =>
  (await request(app).post('/api/auth/login').send({ email, password })).body.token as string;

describe('sign-up code', () => {
  afterEach(() => {
    delete process.env.SIGNUP_CODE;
  });

  it('is only needed to start a new household', async () => {
    expect((await request(app).get('/api/auth/config')).body).toEqual({
      signupCodeRequired: false,
      deploymentMode: 'self_hosted',
      supportUrl: DEFAULT_SUPPORT_URL,
    });
    const owner = await signUp(); // before the code is set
    const invite = (await owner.api.get('/api/auth/me')).body.household.inviteCode;

    process.env.SIGNUP_CODE = 'Basil-Thyme';
    expect((await request(app).get('/api/auth/config')).body).toEqual({
      signupCodeRequired: true,
      deploymentMode: 'self_hosted',
      supportUrl: DEFAULT_SUPPORT_URL,
    });

    const base = { password: PASSWORD, name: 'New Cook' };
    const noCode = await request(app).post('/api/auth/signup').send({ ...base, email: uniqueEmail() });
    expect(noCode.status).toBe(403);
    const wrong = await request(app).post('/api/auth/signup').send({ ...base, email: uniqueEmail(), signupCode: 'basil' });
    expect(wrong.status).toBe(403);
    // Case and stray spaces don't matter; people type these from a text message.
    const right = await request(app).post('/api/auth/signup').send({ ...base, email: uniqueEmail(), signupCode: ' basil-thyme ' });
    expect(right.status).toBe(201);
    const joined = await request(app).post('/api/auth/signup').send({ ...base, email: uniqueEmail(), inviteCode: invite });
    expect(joined.status).toBe(201);
  });

  it('rejects a malformed email', async () => {
    const res = await request(app).post('/api/auth/signup').send({ email: 'not-an-email', password: PASSWORD, name: 'X' });
    expect(res.status).toBe(400);
  });
});

describe('signing out everywhere', () => {
  it('"sign out other devices" keeps only the device that asked', async () => {
    const user = await signUp();
    const phone = await login(user.email);
    const res = await asToken(phone).post('/api/auth/sign-out-others');
    expect(res.status).toBe(200);

    expect((await user.api.get('/api/auth/me')).status).toBe(401);
    expect((await asToken(phone).get('/api/auth/me')).status).toBe(401);
    expect((await asToken(res.body.token).get('/api/auth/me')).status).toBe(200);
    // Logging in again still works.
    expect((await asToken(await login(user.email)).get('/api/auth/me')).status).toBe(200);
  });

  it('a password change signs out the other devices', async () => {
    const user = await signUp();
    const res = await user.api.post('/api/auth/change-password').send({ currentPassword: PASSWORD, newPassword: 'a-brand-new-pass' });
    expect(res.status).toBe(200);
    expect((await user.api.get('/api/auth/me')).status).toBe(401);
    expect((await asToken(res.body.token).get('/api/auth/me')).status).toBe(200);
  });

  it("a housemate resetting your password signs you out", async () => {
    const owner = await signUp();
    const invite = (await owner.api.get('/api/auth/me')).body.household.inviteCode;
    const mate = await signUp({ inviteCode: invite });
    await owner.api.post(`/api/auth/household/members/${mate.userId}/reset-password`)
      .send({ currentPassword: PASSWORD, newPassword: 'reset-by-owner' });
    expect((await mate.api.get('/api/auth/me')).status).toBe(401);
    expect((await owner.api.get('/api/auth/me')).status).toBe(200);
  });
});

describe('your data', () => {
  it('exports the household as one JSON file, without secrets', async () => {
    const user = await signUp();
    await createRecipe(user, 'Export Pasta');
    const res = await user.api.get('/api/account/export');
    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toMatch(/attachment; filename="simmer-export-/);
    expect(res.body.recipes[0]).toMatchObject({ name: 'Export Pasta', servings: 2 });
    expect(res.body.recipes[0].ingredients.map((i: { name: string }) => i.name)).toEqual(['spaghetti', 'olive oil']);
    expect(res.body.members[0].email).toBe(user.email);
    expect(JSON.stringify(res.body)).not.toMatch(/password_hash|import_key|\$2[aby]\$/);
  });

  it('deleting an account leaves the household to the others, until the last one leaves', async () => {
    const owner = await signUp();
    await createRecipe(owner, 'Shared Soup');
    const invite = (await owner.api.get('/api/auth/me')).body.household.inviteCode;
    const mate = await signUp({ inviteCode: invite });

    expect((await mate.api.delete('/api/account').send({ password: 'wrong-password' })).status).toBe(400);
    expect((await mate.api.delete('/api/account').send({ password: PASSWORD })).body).toEqual({ deleted: 'account' });
    expect((await mate.api.get('/api/auth/me')).status).toBe(401);
    expect((await owner.api.get('/api/recipes')).body.map((r: { name: string }) => r.name)).toContain('Shared Soup');

    expect((await owner.api.delete('/api/account').send({ password: PASSWORD })).body).toEqual({ deleted: 'household' });
    expect((await pool.query('SELECT 1 FROM households WHERE id = $1', [owner.householdId])).rows).toHaveLength(0);
    expect((await pool.query('SELECT 1 FROM recipes WHERE household_id = $1', [owner.householdId])).rows).toHaveLength(0);
    expect((await request(app).post('/api/auth/login').send({ email: owner.email, password: PASSWORD })).status).toBe(401);
  });
});
