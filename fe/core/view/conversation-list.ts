import { activityOrder, activityStateOf, attentionOfCard, cardActivityOf, type ActivityState, type CardActivity } from '../domain/activity.js';
import { byPrimaryThenRecency, conversationDisplayTitle, type Conversation } from '../domain/conversation.js';

export type ConversationListInput = Readonly<{
  conversations: readonly Conversation[];
  cards: Readonly<Record<string, CardActivity>>;
  order?: 'activity-first';
  unreadIds?: ReadonlySet<string>;
  /** Conversations explicitly owning a pending user question, supplied by their host. */
  awaitingInputIds?: ReadonlySet<string>;
}>;

/** Shared fold for ordinary conversation lists and mixed work-card groups. */
export function deriveConversationList(input: ConversationListInput): readonly Readonly<{
  conversation: Conversation;
  name: string;
  activity: ActivityState;
  unread: boolean;
}>[] {
  const rows = input.conversations.toSorted(byPrimaryThenRecency).map(conversation => {
    const verdict = cardActivityOf(input, conversation.id);
    const unread = input.unreadIds?.has(conversation.id) ?? false;
    const cardAttention = attentionOfCard(verdict);
    const activity = activityStateOf({ working: verdict === 'working',
      attention: cardAttention === 'failed' ? 'failed'
        : input.awaitingInputIds?.has(conversation.id) ? 'input' : cardAttention, unread });
    return { conversation, name: conversationDisplayTitle(conversation), activity, unread };
  });
  return input.order === 'activity-first'
    ? rows.toSorted((a, b) => activityOrder[a.activity] - activityOrder[b.activity])
    : rows;
}
