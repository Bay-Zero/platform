export const createVerifier = "bay.password.v1.create";
export const verifyPassword = "bay.password.v1.verify";
export interface PasswordApi {
  [createVerifier]: { input: { password: string }; output: string };
  [verifyPassword]: {
    input: { password: string; verifier: string };
    output: boolean;
  };
}
