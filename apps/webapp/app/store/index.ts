import { create } from 'zustand';
import { devtools } from 'zustand/middleware';
import type {
  StoreState,
  AppUser,
  MembershipOrganization,
  MembershipWithOrganization,
  AppSubscription,
  AskMojiViewingState,
} from '~/types';
import type { Role } from '@classmoji/database/client';

type SetState = (fn: ((state: StoreState) => Partial<StoreState>) | Partial<StoreState>) => void;

const createUserSlice = (set: SetState) => ({
  tokenBalance: null as number | null,
  role: null as Role | null,
  classroom: null as MembershipOrganization | null,
  user: null as AppUser | null,
  membership: null as MembershipWithOrganization | null,
  subscription: null as AppSubscription | null,
  setRole: (role: Role | null) =>
    set((state: StoreState) => {
      if (state.role === role) return state;
      return { role };
    }),
  setMembership: (membership: MembershipWithOrganization | null) =>
    set((state: StoreState) => {
      if (state.membership?.id === membership?.id) return state;
      return { membership };
    }),
  setClassroom: (classroom: MembershipOrganization | null) =>
    set((state: StoreState) => {
      const isSameId = state.classroom?.id === classroom?.id;
      // Compare timestamps instead of Date objects
      const isSameUpdatedAt =
        state.classroom?.updated_at?.getTime() === classroom?.updated_at?.getTime();
      // Also check settings updated_at since settings changes don't update classroom updated_at
      const isSameSettingsUpdatedAt =
        state.classroom?.settings?.updated_at?.getTime() ===
        classroom?.settings?.updated_at?.getTime();

      if (isSameId && isSameUpdatedAt && isSameSettingsUpdatedAt) {
        return state;
      }
      return { classroom };
    }),
  // Replace on any new object, not only on a new id: the row's fields change
  // too (email, school_id from account settings), and comparing ids alone
  // kept the old values on screen until a full reload.
  setUser: (user: AppUser | null) =>
    set((state: StoreState) => {
      if (state.user === user) return state;
      return { user };
    }),
  setSubscription: (subscription: AppSubscription | null) =>
    set((state: StoreState) => {
      if (state.subscription?.id === subscription?.id) return state;
      return { subscription };
    }),
  setTokenBalance: (tokenBalance: number | null) => set({ tokenBalance }),
});

const createAppSlice = (set: SetState) => ({
  showSpinner: false,
  setShowSpinner: (showSpinner: boolean) => set({ showSpinner }),
});

const createAskMojiSlice = (set: SetState) => ({
  isAskMojiOpen: false,
  setAskMojiOpen: (isAskMojiOpen: boolean) => set({ isAskMojiOpen }),
  askMojiEnabled: false,
  setAskMojiEnabled: (askMojiEnabled: boolean) =>
    set((state: StoreState) => {
      if (state.askMojiEnabled === askMojiEnabled) return state;
      return { askMojiEnabled };
    }),
  askMojiActive: false,
  setAskMojiActive: (askMojiActive: boolean) => set({ askMojiActive }),
  // What the user has open, as the routes on screen publish it
  // (useAskMojiViewing): a stack of publishers, the one rendered last on top.
  // `askMojiViewing` is the top, a hint for the panel's "Viewing" chip and the
  // next message's metadata; the server resolves and checks it. Closing a
  // drawer that published its own viewing restores the page's under it.
  askMojiViewingStack: [] as AskMojiViewingState[],
  askMojiViewing: null as AskMojiViewingState | null,
  publishAskMojiViewing: (viewing: AskMojiViewingState) =>
    set((state: StoreState) => {
      const at = state.askMojiViewingStack.findIndex(v => v.owner === viewing.owner);
      if (at >= 0 && sameViewing(state.askMojiViewingStack[at], viewing)) return state;
      const stack =
        at >= 0
          ? state.askMojiViewingStack.map((v, i) => (i === at ? viewing : v))
          : [...state.askMojiViewingStack, viewing];
      return viewingStackState(state, stack);
    }),
  withdrawAskMojiViewing: (owner: string) =>
    set((state: StoreState) => {
      if (!state.askMojiViewingStack.some(v => v.owner === owner)) return state;
      return viewingStackState(
        state,
        state.askMojiViewingStack.filter(v => v.owner !== owner)
      );
    }),
  // How many mounted routes ask for Ask Moji to be hidden (useHideAskMoji):
  // a live quiz attempt. Hidden while above zero.
  askMojiHideCount: 0,
  addAskMojiHide: () =>
    set((state: StoreState) => ({ askMojiHideCount: state.askMojiHideCount + 1 })),
  removeAskMojiHide: () =>
    set((state: StoreState) => ({ askMojiHideCount: Math.max(0, state.askMojiHideCount - 1) })),
});

/** The stack, and its top: the publisher rendered last (highest `seq`). */
const viewingStackState = (state: StoreState, stack: AskMojiViewingState[]) => {
  let top: AskMojiViewingState | null = null;
  for (const v of stack) if (!top || v.seq > top.seq) top = v;
  return {
    askMojiViewingStack: stack,
    askMojiViewing: sameViewing(state.askMojiViewing, top) ? state.askMojiViewing : top,
  };
};

const sameViewing = (a: AskMojiViewingState | null, b: AskMojiViewingState | null) =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.kind === b.kind &&
    a.id === b.id &&
    a.slide === b.slide &&
    a.title === b.title &&
    a.owner === b.owner &&
    a.seq === b.seq);

const useStore = create<StoreState>()(
  devtools(set => ({
    ...createUserSlice(set),
    ...createAppSlice(set),
    ...createAskMojiSlice(set),
  }))
);

export default useStore;
