// Home video banner: browsers only let a video start by itself when it is
// muted, so this button turns the sound on and off. It talks to the YouTube
// player through its postMessage interface (the embed has enablejsapi=1).
(() => {
  const button = document.getElementById("sound-toggle");
  const frame = document.querySelector(".video-banner iframe");
  if (!button || !frame) return;

  const send = (func, args = []) =>
    frame.contentWindow.postMessage(JSON.stringify({ event: "command", func, args }), "https://www.youtube-nocookie.com");

  let soundOn = false;
  button.addEventListener("click", () => {
    soundOn = !soundOn;
    if (soundOn) {
      send("unMute");
      send("setVolume", [100]);
      send("playVideo");
    } else {
      send("mute");
    }
    button.setAttribute("aria-pressed", String(soundOn));
    button.querySelector(".sound-label").textContent = soundOn ? "Sound off" : "Sound on";
  });
})();
