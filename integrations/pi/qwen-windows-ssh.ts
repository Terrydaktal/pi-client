// Pi resolves this adapter alongside its pinned runtime; the implementation is
// dependency-injected and directly testable without loading a model/provider.
import { Type } from "typebox";
import { installWindowsSsh } from "./qwen-windows-ssh.mjs";

export default function windowsSsh(pi) {
  installWindowsSsh(pi, { Type });
}
