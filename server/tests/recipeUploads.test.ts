// Recipe photo uploads: only real images are saved, and a photo file is
// removed from disk once no recipe uses it.
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { signUp } from './helpers';
import { UPLOADS_DIR } from '../src/config/uploads';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]).toString('base64');
const onDisk = (url: string) => fs.existsSync(path.join(UPLOADS_DIR, path.basename(url)));

describe('recipe image uploads', () => {
  it('saves a real image under an unguessable name', async () => {
    const user = await signUp();
    const res = await user.api.post('/api/recipes/upload-image').send({ image: PNG, mediaType: 'image/png' });
    expect(res.status).toBe(201);
    expect(res.body.url).toMatch(/^\/uploads\/recipe-\d+-[0-9a-f]{32}\.png$/);
    expect(onDisk(res.body.url)).toBe(true);
    fs.unlinkSync(path.join(UPLOADS_DIR, path.basename(res.body.url)));
  });

  it.each([
    ['an SVG labelled as JPEG', Buffer.from('<svg onload="alert(1)"/>').toString('base64'), 'image/jpeg'],
    ['a PNG labelled as JPEG', PNG, 'image/jpeg'],
  ])('rejects %s', async (_name, image, mediaType) => {
    const user = await signUp();
    const res = await user.api.post('/api/recipes/upload-image').send({ image, mediaType });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Invalid or unsupported image file');
  });

  it('deletes a photo once its recipe is deleted or re-photographed', async () => {
    const user = await signUp();
    const upload = async () =>
      (await user.api.post('/api/recipes/upload-image').send({ image: PNG, mediaType: 'image/png' })).body.url as string;

    const first = await upload();
    const recipe = (await user.api.post('/api/recipes').send({ name: 'Toast', servings: 2, image_url: first })).body;

    // Edits that keep the same photo leave it alone.
    await user.api.put(`/api/recipes/${recipe.id}`).send({ name: 'Better toast' });
    expect(onDisk(first)).toBe(true);

    const second = await upload();
    await user.api.put(`/api/recipes/${recipe.id}`).send({ image_url: second });
    expect(onDisk(first)).toBe(false);
    expect(onDisk(second)).toBe(true);

    await user.api.delete(`/api/recipes/${recipe.id}`);
    expect(onDisk(second)).toBe(false);
  });

  it('keeps a photo that another recipe still uses', async () => {
    const user = await signUp();
    const url = (await user.api.post('/api/recipes/upload-image').send({ image: PNG, mediaType: 'image/png' })).body.url;
    const a = (await user.api.post('/api/recipes').send({ name: 'A', servings: 2, image_url: url })).body;
    const b = (await user.api.post('/api/recipes').send({ name: 'B', servings: 2, image_url: url })).body;

    await user.api.delete(`/api/recipes/${a.id}`);
    expect(onDisk(url)).toBe(true);
    await user.api.delete(`/api/recipes/${b.id}`);
    expect(onDisk(url)).toBe(false);
  });
});
