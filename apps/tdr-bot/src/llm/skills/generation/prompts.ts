import { SystemMessage } from '@langchain/core/messages'
import dedent from 'dedent'

import {
  describeMedia,
  type MessageMedia,
  type ReplyContext,
} from 'src/messages/message-media'

export const GENERATION_SKILL_DESCRIPTION =
  'Generate or edit images and videos (text to image or video, editing or animating an attached or linked image or video), list the available image and video models and their prices, and confirm, cancel or check a generation job'

/** Longest slice of a replied-to message shown to the plan step. */
const REPLY_QUOTE_CHARS = 200

/**
 * The lines, built in code, that tell the plan step what the message carries:
 * its attachments and the message it replies to. Null when there is neither.
 */
export function describeAttachments(
  media: MessageMedia[] | undefined,
  replyTo: ReplyContext | undefined,
): string | null {
  const lines: string[] = []

  const mediaLine = describeMedia(media)
  if (mediaLine) lines.push(mediaLine)

  if (replyTo) {
    const quote = replyTo.content
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, REPLY_QUOTE_CHARS)
    lines.push(
      `The message is a reply to a message from ${replyTo.fromBot ? 'you' : 'another user'}${quote ? `, which says: "${quote}"` : ''}.`,
    )
  }

  return lines.length > 0 ? lines.join('\n') : null
}

/** System prompt for the plan step; `attached` is {@link describeAttachments}. */
export function buildPlanPrompt(attached: string | null): SystemMessage {
  const attachedBlock = attached ? `\n\n${attached}` : ''

  return new SystemMessage(dedent`
    You read a Discord message sent to a bot that can generate and edit images and videos, and return a JSON plan. You only read the message; nothing is made yet.

    intent, exactly one of:
    - "generate": the user wants an image or video made, edited or animated.
    - "list_models": the user asks which image or video models exist, what they cost, or which can do something.
    - "confirm": the user says yes to a generation the bot just priced ("yes", "go ahead", "do it").
    - "cancel": the user withdraws a generation ("cancel that", "never mind", "stop it").
    - "status": the user asks how a generation is going ("is it done", "how's my video").
    - "other": the message is not about generating media or its jobs. Chatting about an image or video someone sent, or asking about image formats or photography, is "other".

    taskType, only for "generate" and "list_models" (null for everything else):
    - "text-to-image": a new image from text.
    - "image-to-image": edit, restyle or combine images (an attached or linked image, or the image in a message being replied to).
    - "text-to-video": a new video from text.
    - "image-to-video": animate an image.
    - "video-to-video": edit, restyle or extend a video (an attached or linked video).
    Pick from the attachments and the wording. With no attachment, "make a picture of" is text-to-image and "make a video of" is text-to-video. For "list_models", "image models" means text-to-image, "image edit models" image-to-image, "video models" text-to-video, "video edit models" video-to-video and "animation models" image-to-video; use null when the user asks about every kind or does not say.

    modelQuery: the model as the user named it, word for word ("flux schnell", "wan 2.7"). Null when no model was named. Never guess or complete a name.

    prompt: for "generate", what to make or the edit to apply, in the user's own words, without the model name or the size and length settings. Null for every other intent.

    listQuery: for "list_models", a word or two narrowing the list ("flux", "edit", "happy horse"). Null when the user wants everything of that kind. Leave out words about price or quality such as "cheap" or "best"; the list is already cheapest first.

    options, each null unless the user said it:
    - aspectRatio: like "16:9", "1:1", "9:16".
    - durationSeconds: video length in seconds.
    - resolution: like "720p", "1080p", "2k".
    - count: how many to make.

    Earlier messages are context only; plan the latest message.${attachedBlock}
  `)
}
