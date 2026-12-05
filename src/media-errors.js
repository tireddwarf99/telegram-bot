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
import { mediaMessages } from './messages.js';
export { mediaMessages };

export function mediaErrorText(error, platform, messages = mediaMessages) {
  if (error.code === 413 || error.reason === 'too_large' ||
      /file (?:is )?too (?:big|large)|request entity too large/i.test(error.message)) return messages.tooLarge;
  if (platform === 'instagram') {
    if (error.reason === 'unsupported') return messages.instagramUnsupported;
    if (error.reason === 'empty') return messages.instagramEmpty;
    return messages.instagramFailure;
  }
  if (error.reason === 'empty' || (platform === 'youtube' && error.reason === 'unsupported')) {
    return messages.noVideo;
  }
  if (error.reason === 'temporary' || isTransient(error)) {
    return platform === 'youtube' ? messages.youtubeTemporary : messages.tiktokTemporary;
  }
  return messages.failure;
}
