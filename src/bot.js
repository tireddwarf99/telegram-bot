import { setTimeout as delay } from 'node:timers/promises';
import { findLinks, linkPlatform } from './downloads.js';
import { mediaErrorText, mediaMessages } from './media-errors.js';
import { isInvalidFile, TelegramError } from './telegram.js';

const welcome = [
  '👋 <b>TikTok, Instagram &amp; YouTube Downloader</b>',
  'Send a TikTok, Instagram Reel or YouTube Short link to get the video in this chat.',
].join('\n\n');
const help = [
  '❓ <b>How to download a video</b>',
  'Paste a TikTok, Instagram Reel or YouTube Short link. You can send several links in one message.',
  '/start — menu\n/help — instructions\n/about — about the bot\n/stats — download statistics',
].join('\n\n');
const about = 'ℹ️ <b>About</b>\n\nA Node.js bot that downloads public TikTok videos, Instagram Reels and YouTube Shorts.';
const button = (text, data) => ({ text, callback_data: `menu:${data}` });
const menu = { inline_keyboard: [
  [button('⬇️ Download video', 'download'), button('❓ Help', 'help')],
  [button('ℹ️ About', 'about'), button('📊 Statistics', 'stats')],
] };
const back = { inline_keyboard: [[button('⬅️ Back to menu', 'main')]] };
const adminCommands = new Set(['adminstats', 'broadcast', 'clearcache', 'logs', 'ban', 'unban', 'restart']);
const menuPages = new Map([
  ['main', welcome], ['help', help], ['about', about],
  ['download', '⬇️ Paste a TikTok, Instagram Reel or YouTube Short link into the chat to download it.'],
]);

function escapeHtml(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function trim(value, count) {
  const letters = Array.from(String(value));
  return letters.length > count ? letters.slice(0, count - 1).join('') + '…' : letters.join('');
}

function senderCaption(message) {
  if (message.chat.type !== 'group' && message.chat.type !== 'supergroup') return {};
  const { first_name: first, last_name: last, username } = message.from;
  const name = message.sender_chat?.title || [first, last].filter(Boolean).join(' ') || username || '';
  const caption = trim(name.replace(/\s+/g, ' ').trim(), 256);
  return caption ? { caption, caption_entities: [{ type: 'code', offset: 0, length: caption.length }] } : {};
}

function formatStats(db, admin = false) {
  const stats = db.stats();
  return [
    admin ? '📊 <b>Admin statistics</b>\n' : '📊 <b>Statistics</b>\n',
    `👤 Registered users: <b>${stats.registered_users}</b>`,
    ...(admin ? [`🚫 Banned users: <b>${stats.banned_users}</b>`] : []),
    `✅ Successful downloads: <b>${stats.total_downloads}</b>`,
    `❌ Failed downloads: <b>${stats.total_failed}</b>`,
    `⚡ Cache hits: <b>${stats.cache_hits}</b>`,
  ].join('\n');
}

export function createBot({ telegram, botUser, db, downloads, config, log, signal, restart }) {
  const { call } = telegram;
  const chatActions = new Map();

  function target(message) {
    return {
      chat_id: message.chat.id,
      ...(message.is_topic_message && message.message_thread_id ? { message_thread_id: message.message_thread_id } : {}),
    };
  }

  function send(message, text, extra = {}) {
    return call('sendMessage', { ...target(message), text, parse_mode: 'HTML', ...extra });
  }

  function edit(message, text, extra = {}) {
    return call('editMessageText', {
      chat_id: message.chat.id, message_id: message.message_id, text, parse_mode: 'HTML', ...extra,
    });
  }

  function remove(message) {
    return call('deleteMessage', { chat_id: message.chat.id, message_id: message.message_id });
  }

  async function bestEffort(action) {
    try {
      return await action();
    } catch (error) {
      log.debug(error.message);
    }
  }

  async function withUploadStatus(message, work) {
    const chat = target(message);
    const key = `${chat.chat_id}:${chat.message_thread_id ?? ''}`;
    let state = chatActions.get(key);
    if (!state) {
      const stop = new AbortController();
      let updating = false;
      const update = async () => {
        if (updating || stop.signal.aborted || signal.aborted) return;
        updating = true;
        try {
          await call('sendChatAction', { ...chat, action: 'upload_document' }, { signal: stop.signal });
        } catch (error) {
          if (!stop.signal.aborted && !signal.aborted) log.debug(error.message);
        } finally {
          updating = false;
        }
      };
      const timer = setInterval(update, 4000);
      timer.unref();
      state = { users: 0, stop, timer };
      chatActions.set(key, state);
      void update();
    }
    state.users++;
    try {
      return await work();
    } finally {
      if (--state.users === 0) {
        clearInterval(state.timer);
        state.stop.abort();
        chatActions.delete(key);
      }
    }
  }

  async function sendPhotos(message, photos) {
    const chat = target(message);
    const caption = senderCaption(message);
    const albumLimit = 10;
    for (let offset = 0; offset < photos.length; offset += albumLimit) {
      const batch = photos.slice(offset, offset + albumLimit);
      const batchCaption = offset === 0 ? caption : {};
      if (batch.length === 1) {
        await call('sendPhoto', { ...chat, ...batchCaption }, { file: { ...batch[0], field: 'photo' } });
        continue;
      }
      const files = batch.map((photo, index) => ({ ...photo, field: `photo${index}` }));
      const media = files.map(({ field }, index) => ({
        type: 'photo', media: `attach://${field}`, ...(index === 0 ? batchCaption : {}),
      }));
      await call('sendMediaGroup', { ...chat, media }, { files });
    }
  }

  async function processLink(message, url) {
    const platform = linkPlatform(new URL(url));
    const userId = message.from.id;
    let video;
    let staleFileId;
    const deliver = async (result) => {
      video = result;
      if (result.photos) {
        await sendPhotos(message, result.photos);
        return true;
      }
      if (result.oversized) {
        const extra = platform !== 'youtube' && result.url.length <= 2048
          ? { reply_markup: { inline_keyboard: [[{ text: '⬇️ Download video', url: result.url }]] } }
          : {};
        await send(message, mediaMessages.tooLarge, extra);
        return false;
      }

      const kind = result.fileId
        ? result.fileKind
        : result.size > config.maxUploadBytes ? 'document' : 'video';
      const params = { ...target(message), ...senderCaption(message) };
      const upload = (field, fileId) => {
        const method = field === 'video' ? 'sendVideo' : 'sendDocument';
        const media = field === 'video' ? { ...params, supports_streaming: true } : params;
        const filename = `${platform}.mp4`;
        return fileId
          ? call(method, { ...media, [field]: fileId })
          : call(method, media, { file: { field, path: result.path, filename } });
      };
      if (result.fileId) {
        try {
          await upload(kind, result.fileId);
        } catch (error) {
          if (isInvalidFile(error)) {
            staleFileId = result.fileId;
            db.forgetFile(result.id, staleFileId);
          }
          throw error;
        }
        return true;
      }

      let sent;
      try {
        sent = await upload(kind);
      } catch (error) {
        if (kind !== 'video' || !(error instanceof TelegramError) || error.code !== 400 ||
            !/video|media|file type/i.test(error.message.split(': ').slice(1).join(': '))) throw error;
        sent = await upload('document');
      }
      if (result.id && config.cacheTtl) {
        const sentKind = sent?.video ? 'video' : 'document';
        const id = sent?.[sentKind]?.file_id;
        if (id) await bestEffort(() => db.saveFile(result.id, id, sentKind));
      }
      return true;
    };

    let sentMedia;
    try {
      try {
        sentMedia = await downloads.withVideo(url, deliver);
      } catch (error) {
        if (!staleFileId || !isInvalidFile(error)) throw error;
        sentMedia = await downloads.withVideo(url, deliver, staleFileId);
      }
    } catch (error) {
      if (signal.aborted) return false;
      log.warn(`${platform} processing failed: ${error.message}`);
      await bestEffort(() => db.record(userId, url, video, 'failed', trim(error.message, 2000)));
      await send(message, mediaErrorText(error, platform));
      return false;
    }

    await bestEffort(() => db.record(userId, url, video, 'success'));
    return sentMedia;
  }

  async function broadcast(message, text) {
    if (!text) return send(message, 'Usage: /broadcast &lt;message text&gt;');
    const notification = `📢 <b>Announcement</b>\n\n${escapeHtml(text)}`;
    if (text.length > 4000) return send(message, 'The announcement is too long (maximum 4,000 characters).');
    const users = db.userIds();
    const status = await send(message, `📣 Broadcasting to ${users.length} users…`);
    let sent = 0;
    for (const chatId of users) {
      signal.throwIfAborted();
      try {
        await call('sendMessage', { chat_id: chatId, text: notification, parse_mode: 'HTML' });
        sent++;
      } catch (error) {
        log.debug(`Broadcast to ${chatId} failed: ${error.message}`);
      }
      await delay(50, undefined, { signal });
    }
    await edit(status, `✅ Broadcast finished. Sent: ${sent}. Failed: ${users.length - sent}.`);
  }

  async function admin(message, command, args) {
    if (message.from.is_bot || !config.adminIds.has(message.from.id)) return;
    switch (command) {
      case 'adminstats': return send(message, formatStats(db, true));
      case 'broadcast': return broadcast(message, args);
      case 'clearcache': return send(message, `🧹 Removed ${db.clearCache()} cache entries.`);
      case 'logs': {
        const tail = log.tail();
        return send(message, tail ? `<pre>${escapeHtml(tail.slice(-3500))}</pre>` : 'No log entries yet.');
      }
      case 'ban':
      case 'unban': {
        const id = Number(args);
        if (!/^\d+$/.test(args) || !Number.isSafeInteger(id) || id < 1) {
          return send(message, `Usage: /${command} &lt;user_id&gt;`);
        }
        const banned = command === 'ban';
        db.setBanned(id, banned);
        return send(message, banned ? `🚫 Banned user ${id}.` : `✅ Unbanned user ${id}.`);
      }
      case 'restart':
        await send(message, '♻️ Restarting the bot…');
        log.info(`Restart requested by admin ${message.from.id}`);
        restart();
        break;
    }
  }

  async function callback(query) {
    if (!query.message || !query.data?.startsWith('menu:')) return;
    await bestEffort(() => call('answerCallbackQuery', { callback_query_id: query.id }));
    const page = query.data.slice(5);
    const text = page === 'stats' ? formatStats(db) : menuPages.get(page);
    if (text) await edit(query.message, text, { reply_markup: page === 'main' ? menu : back });
  }

  return {
    async handle(update) {
      const { message, callback_query: query } = update;
      const user = query?.from ?? message?.from;
      if (!user || user.id === botUser.id || (user.is_bot && !message?.sender_chat)) return;
      db.trackUser(user);
      if (db.isBanned(user.id)) return;
      if (query) return callback(query);
      const match = message.text?.match(/^\/(\w+)(?:@(\w+))?(?=\s|$)\s*([\s\S]*)/);
      if (match) {
        const [, rawCommand, mention, args] = match;
        if (mention && mention.toLowerCase() !== botUser.username.toLowerCase()) return;
        const command = rawCommand.toLowerCase();
        if (adminCommands.has(command)) return admin(message, command, args.trim());
        switch (command) {
          case 'start': return send(message, welcome, { reply_markup: menu });
          case 'help': return send(message, help);
          case 'about': return send(message, about);
          case 'stats': return send(message, formatStats(db));
        }
      }
      const links = findLinks(message);
      if (!links.length) return;
      const results = await withUploadStatus(message, () => Promise.allSettled(links.map((link) => processLink(message, link))));
      for (const result of results) {
        if (result.status === 'rejected' && !signal.aborted) log.warn(result.reason.message);
      }
      if (results.every((result) => result.status === 'fulfilled' && result.value)) {
        try {
          await remove(message);
        } catch (error) {
          if (!signal.aborted) log.warn(`Could not delete the source message: ${error.message}`);
        }
      }
    },
  };
}
