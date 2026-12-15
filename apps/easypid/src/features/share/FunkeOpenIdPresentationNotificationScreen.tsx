import { useAppAgent } from '@easypid/agent'
import { InvalidPinError } from '@easypid/crypto/error'
import { useDevelopmentMode, useOverAskingAi } from '@easypid/hooks'
import { isCredentialRecordRevoked } from '@easypid/services/credentialStatus'
import { useLingui } from '@lingui/react/macro'
import {
  BiometricAuthenticationCancelledError,
  type CredentialsForProofRequest,
  type FormattedSubmissionEntrySatisfied,
  type FormattedTransactionData,
  getCredentialsForProofRequest,
  getDisclosedAttributeLabelsForDisplay,
  getFormattedTransactionData,
  storeSharedActivityForCredentialsForRequest,
} from '@package/agent'
import { shareProof } from '@package/agent/invitation/shareProof'
import { usePushToWallet } from '@package/app/hooks/usePushToWallet'
import { secureWalletKey, useIsBiometricsEnabled } from '@package/secure-store/secureUnlock'
import { commonMessages } from '@package/translations'
import { useToastController } from '@package/ui'
import { useLocalSearchParams } from 'expo-router'
import { useCallback, useEffect, useState } from 'react'
import { trustedDidEntities, trustedX509Entities } from '../../constants'
import { setWalletServiceProviderPin } from '../../crypto/WalletServiceProviderClient'
import { useShouldUsePinForSubmission } from '../../hooks/useShouldUsePinForPresentation'
import { useShouldUseCloudHsm } from '../onboarding/useShouldUseCloudHsm'
import { FunkePresentationNotificationScreen } from './FunkePresentationNotificationScreen'
import type { onPinSubmitProps } from './slides/PinSlide'

type Query = { uri: string }

export function FunkeOpenIdPresentationNotificationScreen() {
  const { t } = useLingui()
  const toast = useToastController()
  const params = useLocalSearchParams<Query>()
  const pushToWallet = usePushToWallet()
  const { agent } = useAppAgent()
  const [isDevelopmentModeEnabled] = useDevelopmentMode()
  const [errorReason, setErrorReason] = useState<string>()

  const [credentialsForRequest, setCredentialsForRequest] = useState<CredentialsForProofRequest>()
  const [formattedTransactionData, setFormattedTransactionData] = useState<FormattedTransactionData>()
  const [isSharing, setIsSharing] = useState(false)
  const shouldUsePin = useShouldUsePinForSubmission(credentialsForRequest?.formattedSubmission)
  const [isBiometricsEnabled] = useIsBiometricsEnabled()
  const [shouldUseCloudHsm] = useShouldUseCloudHsm()
  // The share-time PIN exists to prove possession of the wallet key (it re-derives the key and
  // opens the store). When the user has enabled biometric unlock, the biometry-protected copy of
  // that same key gives the same proof with one prompt instead of six digits. The cloud HSM is the
  // exception: it needs the digits themselves to derive its request-signing key.
  const canUseBiometricsInsteadOfPin = !!shouldUsePin && !!isBiometricsEnabled && !shouldUseCloudHsm

  const handleError = useCallback(({ reason, description }: { reason: string; description?: string }) => {
    setIsSharing(false)
    setErrorReason(description ? `${reason}\n${description}` : reason)
    return undefined
  }, [])

  const reasonNoCredentials = t({
    id: 'presentation.noCredentialsSelected',
    message: 'No credentials selected',
    comment: 'Shown when the user tries to accept a proof but no credentials are loaded',
  })

  const reasonPinAuthFailed = t({
    id: 'presentation.pinAuthFailed',
    message: 'PIN authentication failed',
    comment: 'Shown when PIN is required but not provided',
  })

  const reasonAuthFailed = t({
    id: 'presentation.authFailed',
    message: 'Authentication failed',
    comment: 'Shown when authentication with PIN fails for other reasons',
  })

  useEffect(() => {
    if (credentialsForRequest) return

    getCredentialsForProofRequest({
      agent,
      isCredentialRevoked: isCredentialRecordRevoked,
      uri: params.uri,
      trustedX509Entities,
      trustedDidEntities,
    })
      .then((r) => {
        setCredentialsForRequest(r)
        return r
      })
      .catch((error) => {
        const errorMessage =
          error instanceof Error && isDevelopmentModeEnabled ? `Development mode error: ${error.message}` : undefined

        handleError({
          reason: t(commonMessages.presentationInformationCouldNotBeExtracted),
          description: errorMessage,
        })

        agent.config.logger.error('Error getting credentials for request', {
          error,
        })
        return
      })
      .then((r) => {
        if (r) setFormattedTransactionData(getFormattedTransactionData(r))
      })
      .catch((error) => {
        handleError({ reason: error.message })
      })
  }, [credentialsForRequest, params.uri, agent, isDevelopmentModeEnabled, handleError, t])

  const { checkForOverAsking, isProcessingOverAsking, overAskingResponse, stopOverAsking } = useOverAskingAi()

  useEffect(() => {
    if (!credentialsForRequest?.formattedSubmission || !credentialsForRequest?.formattedSubmission.areAllSatisfied) {
      return
    }

    if (isProcessingOverAsking || overAskingResponse) {
      // Already generating or already has result
      return
    }

    const submission = credentialsForRequest.formattedSubmission
    const requestedCards = submission.entries
      .filter((entry): entry is FormattedSubmissionEntrySatisfied => entry.isSatisfied)
      .flatMap((entry) => entry.credentials)

    void checkForOverAsking({
      verifier: {
        name: credentialsForRequest.verifier.name ?? 'No name provided',
        domain: credentialsForRequest.verifier.hostName ?? 'No domain provided',
      },
      name: submission.name ?? 'No name provided',
      purpose: submission.purpose ?? 'No purpose provided',
      cards: requestedCards.map((credential) => ({
        name: credential.credential.display.name ?? 'Card name',
        subtitle: credential.credential.display.description ?? 'Card description',
        requestedAttributes: getDisclosedAttributeLabelsForDisplay(credential),
      })),
    })
  }, [credentialsForRequest, checkForOverAsking, isProcessingOverAsking, overAskingResponse])

  /**
   * Proves the user holds the wallet key by fetching the biometry-protected copy of it.
   * Resolves `false` (rather than throwing) when biometrics is cancelled, fails or is unavailable,
   * so the caller can fall back to the PIN slide instead of ending the flow in an error.
   */
  const authenticateWithBiometrics = useCallback(async () => {
    try {
      const walletKey = await secureWalletKey.getWalletKeyUsingBiometrics(secureWalletKey.getWalletKeyVersion())
      return walletKey !== null
    } catch (error) {
      agent.config.logger.debug('Biometric authentication for presentation failed, falling back to PIN', {
        error,
      })
      return false
    }
  }, [agent])

  const onProofAccept = useCallback(
    async ({ pin, onPinComplete, onPinError }: onPinSubmitProps = {}): Promise<undefined | 'pin-required'> => {
      stopOverAsking()
      if (!credentialsForRequest) return handleError({ reason: reasonNoCredentials })

      setIsSharing(true)

      if (shouldUsePin) {
        if (!pin) {
          if (!canUseBiometricsInsteadOfPin) {
            setIsSharing(false)
            return handleError({ reason: reasonPinAuthFailed })
          }

          const isAuthenticated = await authenticateWithBiometrics()
          if (!isAuthenticated) {
            setIsSharing(false)
            return 'pin-required'
          }
        } else {
          try {
            await setWalletServiceProviderPin(pin.split('').map(Number))
          } catch (e) {
            setIsSharing(false)
            if (e instanceof InvalidPinError) {
              onPinError?.()
              toast.show(t(commonMessages.invalidPinEntered), {
                customData: {
                  preset: 'danger',
                },
              })
              return
            }

            return handleError({
              reason: reasonAuthFailed,
              description:
                e instanceof Error && isDevelopmentModeEnabled ? `Development mode error: ${e.message}` : undefined,
            })
          }
        }
      }

      try {
        await shareProof({
          agent,
          resolvedRequest: credentialsForRequest,
          selectedCredentials: {},
          // Signing a document and approving an agent's action both sign over the transaction data
          acceptTransactionData: !!formattedTransactionData,
        })

        onPinComplete?.()
        await storeSharedActivityForCredentialsForRequest(
          agent,
          credentialsForRequest,
          'success',
          formattedTransactionData
        ).catch(console.error)
      } catch (error) {
        setIsSharing(false)
        if (error instanceof BiometricAuthenticationCancelledError) {
          return handleError({
            reason: t(commonMessages.biometricAuthenticationCancelled),
          })
        }

        if (credentialsForRequest) {
          await storeSharedActivityForCredentialsForRequest(
            agent,
            credentialsForRequest,
            'failed',
            formattedTransactionData
          ).catch(console.error)
        }

        agent.config.logger.error('Error accepting presentation', {
          error,
        })

        // "Presentation could not be shared" on its own carries no diagnostic signal — the same
        // string covers a rejected response, a signing failure and a network error. The underlying
        // error is the only thing that says WHY (for a non-2xx from the verifier's response_uri it
        // carries that response body), so surface it instead of discarding it outside dev mode.
        // Truncated to keep the slide readable; the full error is in the log above.
        const errorDetail = error instanceof Error ? error.message.trim() : undefined
        const truncatedDetail = errorDetail && errorDetail.length > 300 ? `${errorDetail.slice(0, 300)}…` : errorDetail

        return handleError({
          reason: t(commonMessages.presentationCouldNotBeShared),
          description: truncatedDetail
            ? isDevelopmentModeEnabled
              ? `Development mode error: ${errorDetail}`
              : truncatedDetail
            : undefined,
        })
      }
    },
    [
      credentialsForRequest,
      agent,
      shouldUsePin,
      canUseBiometricsInsteadOfPin,
      authenticateWithBiometrics,
      stopOverAsking,
      toast,
      isDevelopmentModeEnabled,
      handleError,
      formattedTransactionData,
      reasonNoCredentials,
      reasonPinAuthFailed,
      t,
      reasonAuthFailed,
    ]
  )

  const onProofDecline = useCallback(async () => {
    stopOverAsking()
    if (credentialsForRequest) {
      await storeSharedActivityForCredentialsForRequest(
        agent,
        credentialsForRequest,
        credentialsForRequest.formattedSubmission.areAllSatisfied ? 'stopped' : 'failed',
        formattedTransactionData
      ).catch(console.error)
    }

    pushToWallet()
    toast.show(t(commonMessages.informationRequestDeclined), {
      customData: { preset: 'danger' },
    })
  }, [agent, credentialsForRequest, formattedTransactionData, pushToWallet, stopOverAsking, t, toast])

  const replace = useCallback(() => pushToWallet(), [pushToWallet])

  return (
    <FunkePresentationNotificationScreen
      key="presentation"
      usePin={shouldUsePin ?? false}
      useBiometricsInsteadOfPin={canUseBiometricsInsteadOfPin}
      onAccept={onProofAccept}
      onDecline={onProofDecline}
      submission={credentialsForRequest?.formattedSubmission}
      isAccepting={isSharing}
      entityId={credentialsForRequest?.verifier.entityId}
      verifierName={credentialsForRequest?.verifier.name}
      logo={credentialsForRequest?.verifier.logo}
      trustedEntities={credentialsForRequest?.verifier.trustedEntities}
      trustMechanism={credentialsForRequest?.trustMechanism}
      onComplete={replace}
      onCancel={replace}
      overAskingResponse={overAskingResponse}
      transaction={formattedTransactionData}
      errorReason={errorReason}
    />
  )
}
