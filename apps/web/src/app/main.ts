import { createApp } from "vue";

import AppRoot from "./AppRoot.vue";
import "../shared/forms.css";
import "../sessions/forms.css";
import "../ospf/forms.css";

const mountPoint = document.querySelector("#appApp");
if (mountPoint) createApp(AppRoot).mount(mountPoint);
