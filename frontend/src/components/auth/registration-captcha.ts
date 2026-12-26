import { useEffect, useRef } from 'react'

type Recaptcha = {
  render: (
    element: HTMLElement,
    options: { sitekey: string; callback: (token: string) => void; 'expired-callback': () => void },
  ) => number
  reset: (widgetId?: number) => void
}

const configuredSiteKey: unknown = import.meta.env.VITE_RECAPTCHA_SITE_KEY
const siteKey = typeof configuredSiteKey === 'string' ? configuredSiteKey.trim() : ''
export const isRegistrationCaptchaRequired = siteKey !== ''

function getRecaptcha() {
  const captchaWindow: Window & { grecaptcha?: Recaptcha } = window
  return captchaWindow.grecaptcha
}

export function useRegistrationCaptcha() {
  const elementRef = useRef<HTMLDivElement | null>(null)
  const widgetId = useRef<number | null>(null)
  const token = useRef('')

  useEffect(() => {
    if (!isRegistrationCaptchaRequired) return
    const scriptId = 'google-recaptcha-script'
    const renderCaptcha = () => {
      const captcha = getRecaptcha()
      if (!elementRef.current || !captcha || widgetId.current !== null) return
      widgetId.current = captcha.render(elementRef.current, {
        sitekey: siteKey,
        callback: (value) => {
          token.current = value
        },
        'expired-callback': () => {
          token.current = ''
        },
      })
    }

    if (!document.getElementById(scriptId)) {
      const script = document.createElement('script')
      script.id = scriptId
      script.src = 'https://www.google.com/recaptcha/api.js?render=explicit'
      script.async = true
      script.defer = true
      script.onload = renderCaptcha
      document.body.appendChild(script)
    } else {
      renderCaptcha()
    }
  }, [])

  function reset() {
    if (widgetId.current !== null) getRecaptcha()?.reset(widgetId.current)
    token.current = ''
  }

  return { elementRef, token, reset }
}
