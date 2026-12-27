import type { CredentialsForProofRequest } from './handler'

export type QtspInfo = CredentialsForProofRequest['verifier']

/**
 * Approval requests from ZADA Agents (zada-agents `docs/wallet-approval.md`): the verifier asks the
 * holder to approve one action of an AI agent, or to add this wallet as a way to approve. The
 * entry carries the lines to show; they are inside what the wallet signs.
 */
export const AGENT_APPROVAL_TYPES = ['zada.io/intent-approval', 'zada.io/wallet-enrol'] as const
export type AgentApprovalType = (typeof AGENT_APPROVAL_TYPES)[number]

export type SigningTransactionData = {
  type: 'qes_authorization'
  documentName: string
  qtsp: QtspInfo
  cardForSigningId?: string
}

export type AgentApprovalTransactionData = {
  type: AgentApprovalType
  /** What the holder is asked to approve, as the verifier wrote it. Shown as is, never interpreted. */
  lines: string[]
  qtsp: QtspInfo
  cardForSigningId?: string
}

export type FormattedTransactionData = SigningTransactionData | AgentApprovalTransactionData | undefined

export const isAgentApprovalTransaction = (
  transaction: FormattedTransactionData
): transaction is AgentApprovalTransactionData =>
  !!transaction && (AGENT_APPROVAL_TYPES as readonly string[]).includes(transaction.type)

// Control characters, zero-width characters and text-direction overrides could hide or reorder what
// the holder reads (an amount, a payee). A request with any of them is refused, not cleaned up.
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what is refused here
const UNSAFE_LINE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/
const MAX_LINES = 8
const MAX_LINE_LENGTH = 200

const getApprovalLines = (display: unknown) => {
  if (
    !Array.isArray(display) ||
    display.length === 0 ||
    display.length > MAX_LINES ||
    !display.every(
      (line): line is string =>
        typeof line === 'string' && line.length > 0 && line.length <= MAX_LINE_LENGTH && !UNSAFE_LINE.test(line)
    )
  ) {
    throw new Error('This approval request cannot be shown safely.')
  }
  return display
}

export const getFormattedTransactionData = (
  credentialsForRequest?: CredentialsForProofRequest
): FormattedTransactionData => {
  if (!credentialsForRequest) return undefined

  const transactionData = credentialsForRequest.transactionData

  if (!transactionData || transactionData.length === 0) return undefined

  // Only allow one transaction data entry
  if (transactionData.length > 1) throw new Error('Multiple transactions are not supported yet.')

  const transactionDataEntry = transactionData[0]
  const entry = transactionDataEntry.entry.transactionData as { type: string } & Record<string, unknown>

  // TODO: this needs to be updated when we support credential selection
  const cardForSigningId = transactionDataEntry.matchedCredentialIds.find((id) =>
    credentialsForRequest.formattedSubmission.entries.find((a) => a.inputDescriptorId === id)
  )

  if ((AGENT_APPROVAL_TYPES as readonly string[]).includes(entry.type)) {
    return {
      type: entry.type as AgentApprovalType,
      lines: getApprovalLines(entry.display),
      qtsp: credentialsForRequest.verifier,
      cardForSigningId,
    }
  }

  // Besides approvals, only qes_authorization is supported at this time
  if (entry.type !== 'qes_authorization') throw new Error('Only document signing is supported at this time.')

  return {
    type: 'qes_authorization',
    documentName: (entry.documentDigests as Array<{ label: string }>)[0].label,
    qtsp: credentialsForRequest.verifier, // Just use RP info for now
    cardForSigningId,
  }
}
