/* Local offline interactivity for archived Squarespace galleries, lightboxes, and mobile menu. */

function initGalleryLightboxes() {
  const wrappers = document.querySelectorAll('.gallery-lightbox-outer-wrapper')

  for (const wrapper of wrappers) {
    const lightbox = wrapper.querySelector('.gallery-lightbox')

    if (!lightbox) continue

    const slides = [...lightbox.querySelectorAll('.gallery-lightbox-item')]

    if (slides.length === 0) continue

    const closeBtn = lightbox.querySelector('.gallery-lightbox-close-btn, [data-close]')
    const backdrop = lightbox.querySelector('.gallery-lightbox-background')
    const prevBtn = lightbox.querySelector('[data-previous] button, [data-test="gallery-lightbox-control-previous"] button')
    const nextBtn = lightbox.querySelector('[data-next] button, [data-test="gallery-lightbox-control-next"] button')

    let currentIndex = -1

    function showSlide(index) {
      const normalized = ((index % slides.length) + slides.length) % slides.length
      currentIndex = normalized

      for (let i = 0; i < slides.length; i += 1) {
        const slide = slides[i]
        const imgBox = slide.querySelector('.gallery-lightbox-item-img')
        const img = slide.querySelector('img')

        if (i === normalized) {
          slide.setAttribute('data-active', 'true')
          slide.setAttribute('data-in', 'true')
          slide.removeAttribute('data-next')

          if (imgBox) imgBox.setAttribute('data-loaded', '')

          if (img) img.style.display = 'block'
        } else {
          slide.removeAttribute('data-active')
          slide.removeAttribute('data-in')
          slide.removeAttribute('data-next')
        }
      }

      const slideId = slides[normalized].getAttribute('data-slide-url')

      if (slideId) {
        const url = new URL(window.location.href)
        url.searchParams.set('itemId', slideId)
        window.history.replaceState(null, '', url.toString())
      }
    }

    function openByItemId(itemId) {
      const idx = slides.findIndex((s) => s.getAttribute('data-slide-url') === itemId)
      showSlide(idx >= 0 ? idx : 0)
      lightbox.setAttribute('data-open', 'true')
      document.body.classList.add('gallery-lightbox-body-hide-overflow')
    }

    function closeLightbox() {
      lightbox.removeAttribute('data-open')
      document.body.classList.remove('gallery-lightbox-body-hide-overflow')

      for (const slide of slides) {
        slide.removeAttribute('data-active')
        slide.removeAttribute('data-in')
        slide.removeAttribute('data-next')
      }

      currentIndex = -1

      const url = new URL(window.location.href)

      if (url.searchParams.has('itemId')) {
        url.searchParams.delete('itemId')
        window.history.replaceState(null, '', url.toString())
      }
    }

    // Bind grid links matching this section (or page-wide if only one lightbox exists).
    const section = wrapper.closest('section') || document
    const links = section.querySelectorAll('.gallery-grid-lightbox-link[href*="itemId="]')

    for (const link of links) {
      link.addEventListener('click', (event) => {
        event.preventDefault()
        const href = link.getAttribute('href') || ''
        const itemId = new URL(href, window.location.origin).searchParams.get('itemId')

        if (itemId) openByItemId(itemId)
      })
    }

    if (closeBtn) closeBtn.addEventListener('click', closeLightbox)

    if (backdrop) backdrop.addEventListener('click', closeLightbox)

    if (prevBtn) {
      prevBtn.addEventListener('click', (event) => {
        event.stopPropagation()
        if (currentIndex >= 0) showSlide(currentIndex - 1)
      })
    }

    if (nextBtn) {
      nextBtn.addEventListener('click', (event) => {
        event.stopPropagation()
        if (currentIndex >= 0) showSlide(currentIndex + 1)
      })
    }

    document.addEventListener('keydown', (event) => {
      if (lightbox.getAttribute('data-open') !== 'true') return

      if (event.key === 'Escape') {
        closeLightbox()
      } else if (event.key === 'ArrowLeft') {
        showSlide(currentIndex - 1)
      } else if (event.key === 'ArrowRight') {
        showSlide(currentIndex + 1)
      }
    })

    // Support direct links containing ?itemId=...
    const initialItemId = new URLSearchParams(window.location.search).get('itemId')

    if (initialItemId && slides.some((s) => s.getAttribute('data-slide-url') === initialItemId)) {
      openByItemId(initialItemId)
    }
  }
}

function initSlideshowGalleries() {
  const blocks = document.querySelectorAll('.sqs-gallery-block-slideshow')

  for (const container of blocks) {
    const galleryRoot = container.closest('.sqs-gallery-block, .sqs-block-gallery, .sqs-block-content') || container.parentElement

    if (!galleryRoot) continue

    const slides = [...container.querySelectorAll('.sqs-gallery-design-stacked-slide')]
    const thumbs = [...galleryRoot.querySelectorAll('.sqs-gallery-thumbnails .sqs-gallery-design-strip-slide')]
    const prevBtn = container.querySelector('.sqs-gallery-controls .previous')
    const nextBtn = container.querySelector('.sqs-gallery-controls .next')

    if (slides.length === 0) continue

    let currentIndex = Math.max(
      0,
      slides.findIndex((slide) => slide.classList.contains('sqs-active-slide')),
    )

    function goToSlide(index) {
      const normalized = ((index % slides.length) + slides.length) % slides.length
      currentIndex = normalized

      for (let i = 0; i < slides.length; i += 1) {
        const slide = slides[i]
        const active = i === normalized

        slide.style.transition = 'opacity 0.35s ease'
        slide.classList.toggle('sqs-active-slide', active)
        slide.style.opacity = active ? '1' : '0'
        slide.style.zIndex = active ? '889' : '888'
        slide.style.visibility = active ? 'visible' : 'hidden'
        slide.style.pointerEvents = active ? 'auto' : 'none'
      }

      for (let i = 0; i < thumbs.length; i += 1) {
        const thumb = thumbs[i]
        const active = i === normalized

        thumb.classList.toggle('sqs-active-slide', active)
        thumb.setAttribute('aria-current', active ? 'true' : 'false')
      }
    }

    for (let i = 0; i < thumbs.length; i += 1) {
      const thumb = thumbs[i]

      thumb.addEventListener('click', (event) => {
        event.preventDefault()
        goToSlide(i)
      })

      thumb.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          goToSlide(i)
        }
      })
    }

    if (prevBtn) {
      prevBtn.addEventListener('click', (event) => {
        event.preventDefault()
        goToSlide(currentIndex - 1)
      })
    }

    if (nextBtn) {
      nextBtn.addEventListener('click', (event) => {
        event.preventDefault()
        goToSlide(currentIndex + 1)
      })
    }

    // Ensure initial slide state is cleanly synchronized.
    goToSlide(currentIndex)
  }
}

function initMobileMenu() {
  const burgerBtns = document.querySelectorAll('.header-burger-btn')

  for (const btn of burgerBtns) {
    btn.addEventListener('click', (event) => {
      event.preventDefault()
      const isOpen = document.body.classList.toggle('header--menu-open')
      btn.setAttribute('aria-expanded', isOpen ? 'true' : 'false')
    })
  }
}

document.addEventListener('DOMContentLoaded', () => {
  initGalleryLightboxes()
  initSlideshowGalleries()
  initMobileMenu()
})
