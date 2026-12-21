export type LinkedIdentity = { authority: string; subject: string };
export type LinkChange = {
  operation: "link" | "unlink";
  current: LinkedIdentity;
  target: LinkedIdentity;
};
export type VerificationPurpose = "login" | "reauthenticate" | "link";
export type Challenge = { nonce: string; purpose: VerificationPurpose };
export type VerificationProvider = {
  available?(): boolean;
  begin(input: Challenge): Promise<string>;
  complete(
    input: Challenge & { proof: string },
  ): Promise<LinkedIdentity | null>;
};
export const verificationMethods = (authority: string) => ({
  begin: "verify." + authority + ".v1.begin",
  complete: "verify." + authority + ".v1.complete",
});

export const continuityMethod = (authority: string) =>
  "verify." + authority + ".v1.attestContinuity";
export type ContinuityChallenge = {
  authority: string;
  previous: string;
  replacement: string;
  nonce: string;
  expires: number;
};
export type ContinuityAttestation = ContinuityChallenge & { continuous: true };
