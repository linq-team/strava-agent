export type { User, StravaCredentials, AuthToken } from './types.js';
export { encrypt, decrypt } from './encryption.js';
export {
  getUser, createUser, updateLastActive,
  getCredentials, setCredentials, clearCredentials,
  isSignedOut, clearSignedOut, consumeJustOnboarded,
  wasConnectPromptedRecently, markConnectPrompted, clearConnectPrompted,
  wasContactShared, markContactShared,
  createAuthToken, verifyAuthToken, markAuthTokenUsed, getAuthTokenChatId,
  getReminderSubscribers, subscribeToReminders, unsubscribeFromReminders, isSubscribedToReminders,
  getConnectedAthleteCount, getConnectedAthletes,
  getWaitlist, isWaitlisted, addToWaitlist, removeFromWaitlist,
} from './db.js';
export type { ReminderSubscriber, WaitlistEntry } from './db.js';
export { generateMagicLink, verifyMagicLinkToken, buildConnectMessage } from './magicLink.js';
export { loadUserContext } from './userContext.js';
export type { UserContext } from './userContext.js';
