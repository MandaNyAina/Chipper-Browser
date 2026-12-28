/** What macOS says under "<name> would like to…". The stock bundle speaks of "This app". */
export const usageTexts = (name) => ({
  NSBluetoothAlwaysUsageDescription: `${name} uses Bluetooth to check that your phone is nearby when you sign in with one of its passkeys.`,
  NSBluetoothPeripheralUsageDescription: `${name} uses Bluetooth to check that your phone is nearby when you sign in with one of its passkeys.`,
  NSAudioCaptureUsageDescription: `A page in ${name} asks to record sound.`,
  NSCameraUsageDescription: `A page in ${name} asks to use the camera.`,
  NSMicrophoneUsageDescription: `A page in ${name} asks to use the microphone.`,
});
