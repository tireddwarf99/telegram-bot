export const welcome = 'кидай сюда тиктоки, шортсы и рилсы, остальное нахуй не надо';
export const help = [
  '❓ <b>How to download a video</b>',
  'Paste a TikTok, Instagram Reel or YouTube Short link. You can send several links in one message.',
  '/start — menu\n/help — instructions\n/about — about the bot\n/stats — download statistics',
].join('\n\n');
export const about = 'ℹ️ <b>About</b>\n\nA Node.js bot that downloads public TikTok videos, Instagram Reels and YouTube Shorts.';
const button = (text, data) => ({ text, callback_data: `menu:${data}` });
export const menu = { inline_keyboard: [
  [button('⬇️ Download video', 'download'), button('❓ Help', 'help')],
  [button('ℹ️ About', 'about'), button('📊 Statistics', 'stats')],
] };
export const back = { inline_keyboard: [[button('⬅️ Back to menu', 'main')]] };

export const menuPages = new Map([
  ['main', welcome], ['help', help], ['about', about],
  ['download', '⬇️ Paste a TikTok, Instagram Reel or YouTube Short link into the chat to download it.'],
]);


export function formatStats(db, admin = false) {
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

export const mediaMessages = {
  tooLarge: 'ДАУН ТЫ ЧТО ПОРНО КАЧАТЬ СОБРАЛСЯ???????? НАХУЯ ТАКОЕ БОЛЬШОЕ ВИДЕО ТЕБЕ, НЕ КИДАЙ МНЕ ТАКОЕ БОЛЬШЕ! ОНО БОЛЬШЕ 50 МБ, ЗАДУМАЙСЯ',
  instagramUnsupported: 'пошёл на хуй',
  instagramEmpty: 'ну и зачем ты это скинул????????? ТУТ НИХУЯ',
  instagramFailure: 'Произошла ошибка: ты родился и высрал эту хуйню мне в чат',
  noVideo: 'НОУ ВИДЕОС ДЛЯ ТЕБЯ',
  tiktokTemporary: 'тикток с запасным загрузчиком легли нахуй, кинь ссылку через пару минут',
  youtubeTemporary: 'ютуб лёг нахуй, кинь ссылку через пару минут',
  failure: 'поломал теперь чини сам хуесос',
};


export const neutralWelcome = 'Send a TikTok, Instagram Reel or YouTube Short link.';
export const neutralMedia = {
  tooLarge: 'This file exceeds the 50 MB upload limit.',
  instagramUnsupported: 'This Instagram post type is unsupported.',
  instagramEmpty: 'No media found in this Instagram post.',
  instagramFailure: 'Could not download this Instagram post.',
  noVideo: 'No downloadable video found.',
  tiktokTemporary: 'TikTok is temporarily unavailable. Try again later.',
  youtubeTemporary: 'YouTube is temporarily unavailable. Try again later.',
  failure: 'Could not download this media.',
};
export const notices = {
  limit: 'Send up to five links per message and ten links per minute.',
  download: '⬇️ Download video',
  broadcastUsage: 'Usage: /broadcast &lt;message text&gt;',
  announcement: text => `📢 <b>Announcement</b>\n\n${text}`,
  tooLong: 'The announcement is too long (maximum 4,000 characters).',
  broadcasting: count => `📣 Broadcasting to ${count} users…`,
  finished: (sent, failed) => `✅ Broadcast finished. Sent: ${sent}. Failed: ${failed}.`,
  cleared: count => `🧹 Removed ${count} cache entries.`,
  noLogs: 'No log entries yet.',
  usage: command => `Usage: /${command} &lt;user_id&gt;`,
  banned: (banned, id) => banned ? `🚫 Banned user ${id}.` : `✅ Unbanned user ${id}.`,
  restarting: '♻️ Restarting the bot…',
};
