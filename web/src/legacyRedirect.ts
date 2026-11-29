import { legacyViewUrl } from "./statusRoute";

// Runs before the app module reads its address (an import is evaluated in order): an old page link becomes the app's own address.
const target = legacyViewUrl(location.pathname, location.search, location.hash);
if (target) history.replaceState(history.state, "", target);
