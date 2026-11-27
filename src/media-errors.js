export class DownloadError extends Error {
  constructor(message, reason = 'failure') {
    super(message);
    this.reason = reason;
  }
}

export function remoteError(status) {
  return Object.assign(new Error(`HTTP ${status}`), { status });
}

export function isTransient(error) {
  const status = error.status ?? error.code;
  return status === 429 || (status >= 500 && status <= 599) ||
    error.name === 'TimeoutError' || error.cause?.name === 'TimeoutError' ||
    ['ECONNABORTED', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN'].includes(error.code);
}

// These chat messages come from the original Telegram Media Bot.
export const mediaMessages = {
  tooLarge: 'ДАУН ТЫ ЧТО ПОРНО КАЧАТЬ СОБРАЛСЯ???????? НАХУЯ ТАКОЕ БОЛЬШОЕ ВИДЕО ТЕБЕ, НЕ КИДАЙ МНЕ ТАКОЕ БОЛЬШЕ! ОНО БОЛЬШЕ 50 МБ, ЗАДУМАЙСЯ',
  instagramUnsupported: 'пошёл на хуй',
  instagramEmpty: 'ну и зачем ты это скинул????????? ТУТ НИХУЯ',
  instagramFailure: 'Произошла ошибка: ты родился и высрал эту хуйню мне в чат',
  tiktokEmpty: 'НОУ ВИДЕОС ДЛЯ ТЕБЯ',
  tiktokTemporary: 'тикток с запасным загрузчиком легли нахуй, кинь ссылку через пару минут',
  youtubeFailure: 'НЕ СМОГ СКАЧАТЬ ЭТОТ ШОРТС',
  youtubeUnsupported: 'НЕ НАШЁЛ НОРМАЛЬНЫЙ ФОРМАТ ДЛЯ СКАЧКИ',
  failure: 'поломал теперь чини сам хуесос',
};

export function mediaErrorText(error, platform) {
  if (error.code === 413 || error.reason === 'too_large' ||
      /file (?:is )?too (?:big|large)|request entity too large/i.test(error.message)) return mediaMessages.tooLarge;
  if (platform === 'instagram') {
    if (error.reason === 'unsupported') return mediaMessages.instagramUnsupported;
    if (error.reason === 'empty') return mediaMessages.instagramEmpty;
    return mediaMessages.instagramFailure;
  }
  if (platform === 'youtube') {
    return error.reason === 'unsupported' ? mediaMessages.youtubeUnsupported : mediaMessages.youtubeFailure;
  }
  if (error.reason === 'empty') return mediaMessages.tiktokEmpty;
  if (error.reason === 'temporary' || isTransient(error)) return mediaMessages.tiktokTemporary;
  return mediaMessages.failure;
}
