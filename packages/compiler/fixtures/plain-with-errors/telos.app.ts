import { defineApplication } from "telos/app";
import svc from "./svc/svc.module.ts";

export default defineApplication({ name: "fixture", modules: [svc] });
