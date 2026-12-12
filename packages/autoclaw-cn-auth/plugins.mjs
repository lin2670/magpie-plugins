// magpie-autoclaw-cn-auth — the package entry the magpie host loads (`main`).
//
// Two fully wired providers from one factory: the 国内版 (`CN_REGION`, id
// `autoclaw`) and the 国际版 (`INTL_REGION`, id `autoclaw-intl`). Each instance
// owns its sign-in methods, chat forwarding, catalog, usage windows and
// check-in; the regions differ only where the deployments do (bare-array task
// list, no subscription route, no web entry, the glm-5.4 catalog).
// `_internal` and the factory stay on `index.mjs` (`exports["."]`), which
// web.mjs and the tests import from.
export { AutoClawAuthPlugin, AutoClawIntlAuthPlugin } from "./index.mjs"
