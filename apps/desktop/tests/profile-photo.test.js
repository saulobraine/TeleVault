'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { TelegramStorage } = require('../src/telegram');

test('TelegramStorage.me devolve a foto de perfil pequena como data URL e tolera falha no download', async () => {
  const storage = new TelegramStorage({ apiId: '1', apiHash: 'x', log: () => {} });
  const photo = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  let photoRequest;
  storage.client = {
    getMe: async () => ({ id: 123n, firstName: 'Ada', lastName: 'Lovelace', username: 'ada', phone: '555' }),
    downloadProfilePhoto: async (user, options) => {
      photoRequest = { user, options };
      return photo;
    },
  };

  const user = await storage.me();

  assert.deepEqual(photoRequest, { user: 'me', options: { isBig: false } });
  assert.equal(user.photoDataUrl, `data:image/jpeg;base64,${photo.toString('base64')}`);
  assert.equal(user.name, 'Ada Lovelace');

  storage.client.downloadProfilePhoto = async () => { throw new Error('Telegram indisponível'); };
  const userWithoutPhoto = await storage.me();
  assert.equal(userWithoutPhoto.photoDataUrl, null);
  assert.equal(userWithoutPhoto.name, 'Ada Lovelace');
});
