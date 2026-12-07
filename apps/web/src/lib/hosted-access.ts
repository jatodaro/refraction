/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

import { createSignal } from "solid-js";
import type { Session } from "@supabase/supabase-js";

export const [session, setSession] = createSignal<Session | null>(null);
export const [signInRequested, setSignInRequested] = createSignal(false);

/** Call on an explicit hosted action, before changing the project or uploading media. */
export function requestHostedAccess(): boolean {
  if (session()) return true;
  setSignInRequested(true);
  return false;
}
