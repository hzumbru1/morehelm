/**
 * Plain words for the reasons a computer could not be connected. The desktop
 * app and the server answer in technical terms; anything not known here is
 * returned as it came.
 */
export function plainConnectError(raw: string): string {
  if (/already (running|listening) at/i.test(raw)) {
    return 'Another program on this computer is in the way, most likely Open Terminal. Stop it, then try again.'
  }
  if (/Open Terminal is not installed/i.test(raw)) {
    return 'This computer needs one more part. Run the command below to install it and connect.'
  }
  if (/Open Terminal (started|exited|did not become)|Open Terminal authentication/i.test(raw)) {
    return 'Open Terminal, the part agents work through, did not start. Try again, or open Advanced to see why.'
  }
  if (/network 'none'/i.test(raw)) {
    return 'Blocking the internet only works on a Mac. Open Advanced and allow internet access.'
  }
  if (/workspace ?root|refusing to mount/i.test(raw)) {
    return 'Agents cannot use that folder. Type the full path of a folder that exists. It cannot be your whole home folder or disk.'
  }
  if (/sandbox|docker|podman/i.test(raw)) {
    return 'To keep agents in one folder, this computer needs Docker Desktop or Podman. Install and start one, then try again. Or open Advanced and let agents use the whole computer.'
  }
  return raw
}
