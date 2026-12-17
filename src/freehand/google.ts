import * as Effect from "effect/Effect"
import * as Semaphore from "effect/Semaphore"
import { GoogleAuth } from "google-auth-library"
import * as auth from "./runtime/auth.ts"

export interface Credentials {
  readonly expire: () => void
  readonly getAccessToken: () => Promise<{ readonly token?: string | null | undefined }>
}

export interface Library {
  readonly find: (scopes: ReadonlyArray<string>) => Promise<Credentials>
}

export const vendor: Library = {
  find: async (scopes) => {
    const client = await new GoogleAuth({ scopes: [...scopes] }).getClient()
    return {
      expire: () => client.setCredentials({ ...client.credentials, access_token: null, expiry_date: null }),
      getAccessToken: () => client.getAccessToken()
    }
  }
}

const text = (error: unknown): string => error instanceof Error ? error.message : String(error)

const refused = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "response" in error && error.response !== undefined

export const make = (library: Library = vendor): auth.GoogleSignIn => {
  const lock = Semaphore.makeUnsafe(1)
  let found: Credentials | null = null
  const token = (force_refresh: boolean): Effect.Effect<string, auth.NeedLogin | auth.AuthError> =>
    Semaphore.withPermit(
      lock,
      Effect.gen(function*() {
        if (found === null) {
          found = yield* Effect.tryPromise({
            try: () => library.find(auth.GOOGLE_SCOPES),
            catch: () => new auth.NeedLogin({ message: auth.GOOGLE_LOGIN })
          })
        }
        const creds = found
        if (force_refresh) creds.expire()
        const answer = yield* Effect.tryPromise({
          try: () => creds.getAccessToken(),
          catch: (error) => {
            if (!refused(error)) {
              return new auth.AuthError({ message: `Google's sign-in service could not be reached: ${text(error)}` })
            }
            found = null
            return new auth.NeedLogin({
              message: `The Google sign-in could not be refreshed (${text(error)}). Run ` +
                "`gcloud auth application-default login`."
            })
          }
        })
        return String(answer.token)
      })
    )
  return { installed: true, token }
}
