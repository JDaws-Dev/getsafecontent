import { useCallback } from 'react';
import { useAction } from 'convex/react';
import { useAuth } from '../contexts/AuthContext';

/**
 * useAction for the paid AI features (song/album reviews, AI search,
 * recommendations). The server only runs them for a signed-in parent, so this
 * adds the parent's login to every call.
 */
export function useAiAction(ref) {
  const action = useAction(ref);
  const { token } = useAuth();
  return useCallback(
    (args) => action({ ...args, userToken: token ?? undefined }),
    [action, token],
  );
}
