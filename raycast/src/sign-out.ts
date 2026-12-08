import { showHUD } from "@raycast/api";
import { showFailureToast } from "@raycast/utils";
import { getSession } from "./config.ts";

export default async function Command() {
  try {
    await getSession().auth.signOut();
    await showHUD("Signed out of Shipshape");
  } catch (error) {
    await showFailureToast(error, { title: "Sign out failed" });
  }
}
