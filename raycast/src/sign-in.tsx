import { popToRoot, showHUD } from "@raycast/api";
import { SignInView } from "./components/SignIn.tsx";

export default function Command() {
  return (
    <SignInView
      onSignedIn={() => {
        void showHUD("Signed in to Shipshape");
        void popToRoot();
      }}
    />
  );
}
