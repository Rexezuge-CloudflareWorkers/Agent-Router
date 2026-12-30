// Barrel for the protocol converters; implementations live in
// CommandCodeAnthropicConverter.ts and CommandCodeResponsesConverter.ts so
// each file stays reviewable on its own.
export { anthropicToolChoice, convertAnthropicRequest, convertAnthropicToChat } from './CommandCodeAnthropicConverter';
export type { AnthropicConversion } from './CommandCodeAnthropicConverter';
export {
  convertResponsesToChat,
  extractInlineImages,
  isResponsesImagePart,
  responsesImagePartsOf,
  responsesReasoningOf,
  responsesTextOf,
  splitToolOutput,
  trimToolImages,
} from './CommandCodeResponsesConverter';
export type { ResponsesConvertOptions } from './CommandCodeResponsesConverter';
