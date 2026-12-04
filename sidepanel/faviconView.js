import { faviconFallbackText, safeFaviconUrl } from "./rowPresentationModel.js";

export function createFavicon(node, options = {}) {
  const slot = document.createElement("span");
  slot.className = "favicon-slot";
  slot.setAttribute("aria-hidden", "true");

  const fallback = document.createElement("span");
  fallback.className = "favicon-fallback";
  slot.appendChild(fallback);
  updateFavicon(slot, node, options);
  return slot;
}

export function updateFavicon(slot, node, options = {}) {
  const fallback = slot.querySelector(".favicon-fallback");
  const initial = faviconFallbackText(node);
  fallback.textContent = initial;
  fallback.classList.toggle("favicon-fallback-generic", !initial);

  const url = safeFaviconUrl(node, options);
  // Remember failed URLs too, so unrelated row patches do not restart a failing request.
  if (slot.dataset.faviconUrl === url) {
    return;
  }
  slot.dataset.faviconUrl = url;
  slot.classList.remove("favicon-loaded");

  // A new image isolates late load/error events from the previous URL.
  const image = document.createElement("img");
  image.className = "favicon";
  image.alt = "";
  image.addEventListener("load", () => {
    if (slot.querySelector(".favicon") === image && image.naturalWidth > 0) {
      slot.classList.add("favicon-loaded");
    }
  });
  image.addEventListener("error", () => {
    if (slot.querySelector(".favicon") === image) {
      slot.classList.remove("favicon-loaded");
      image.removeAttribute("src");
    }
  });
  const previousImage = slot.querySelector(".favicon");
  if (previousImage) {
    previousImage.replaceWith(image);
  } else {
    slot.appendChild(image);
  }
  if (url) {
    image.src = url;
  }
}
