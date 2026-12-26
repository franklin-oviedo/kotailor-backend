const privacyWritePaths = [
  /^\/api\/client\/workshops\/[^/]+\/deletion-requests$/,
  /^\/api\/workshops\/[^/]+\/customers\/[^/]+\/deletion-requests$/,
  /^\/api\/workshops\/[^/]+\/deletion-requests\/[^/]+\/(?:review|identity-attestation|decisions|approvals|conservation|anonymization)$/,
  /^\/api\/workshops\/[^/]+\/customers\/[^/]+\/privacy-holds(?:\/[^/]+\/release)?$/,
];

export function isPrivacyReviewWrite(method: string, path: string): boolean {
  return method === 'POST' && privacyWritePaths.some((pattern) => pattern.test(path));
}
