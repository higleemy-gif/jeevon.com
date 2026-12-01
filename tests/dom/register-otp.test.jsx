/**
 * The registration form's two-step phone-OTP flow.
 *
 * WHY THIS FILE MOCKS, WHEN `app-shell.test.jsx` DOES NOT. The dom project
 * blanks `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY`, so the shared
 * fixture is an UNCONFIGURED client — which is the right fixture for asserting
 * what a visitor with no session sees, and the wrong one for asserting a flow
 * that only exists once the server answers. `RegisterPage` short-circuits to
 * "Supabase is not configured in this build" before it ever calls
 * `signInWithOtp`, so the OTP screen is unreachable without stubs.
 *
 * So `lib/supabase` and `hooks/useAuth` are replaced here, and only here. The
 * stubs are deliberately thin: `rpc` answers the two anon pre-checks and
 * `session_state`, and `requestOtp`/`verifyOtp` record their arguments and
 * return `{ error }` exactly as `AuthProvider` does. Nothing else is faked, so
 * the component under test is the real one.
 *
 * ── THE THING THESE TESTS ARE PROTECTING ────────────────────────────────────
 *
 * `signInWithOtp` with `shouldCreateUser: true` does not merely send a message:
 * GoTrue inserts `auth.users` — firing the trigger that issues the Member ID —
 * and THEN sends the OTP. So step one is where the registration happens and
 * where every refusal lands, and step two only confirms the handset. The
 * assertions below pin that ordering: one `requestOtp` call carrying the whole
 * payload, no second write on verify, and no editable fields on step two.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'

/* -------------------------------------------------------------------------- */
/* The stubs                                                                  */
/* -------------------------------------------------------------------------- */

const rpc = vi.fn()
const requestOtp = vi.fn()
const verifyOtp = vi.fn()

vi.mock('../../src/lib/supabase', () => ({
  get supabase() {
    return { rpc }
  },
  isSupabaseConfigured: true,
}))

vi.mock('../../src/hooks/useAuth', () => ({
  useAuth: () => ({ requestOtp, verifyOtp }),
  useOnJvError: () => () => false,
}))

const { default: RegisterPage } = await import('../../src/components/auth/RegisterPage')
const { TERMS_VERSION } = await import('../../src/lib/validate')

/** `RESEND_COOLDOWN_S` in `RegisterPage`. Kept in step with it by the assertions. */
const RESEND_SECONDS = 30

const SPONSOR = { member_code: 'JEE100001', full_name: 'Rajesh Bidika', is_active: true }
const PLACEMENT = {
  member_code: 'JEE100457',
  full_name: 'Lingaraj Sikha',
  left_free: true,
  right_free: false,
}

/** Route `rpc` by function name, so a test can override one answer at a time. */
function stubRpc({ sponsor = [SPONSOR], placement = [PLACEMENT], session = [{ member_code: 'JEE100123', status: 'inactive' }] } = {}) {
  rpc.mockImplementation(async (name) => {
    if (name === 'validate_sponsor') return { data: sponsor, error: null }
    if (name === 'validate_placement') return { data: placement, error: null }
    if (name === 'session_state') return { data: session, error: null }
    throw new Error(`unexpected rpc: ${name}`)
  })
}

beforeEach(() => {
  rpc.mockReset()
  requestOtp.mockReset()
  verifyOtp.mockReset()
  stubRpc()
  requestOtp.mockResolvedValue({ error: null })
  verifyOtp.mockResolvedValue({ error: null })
})

afterEach(() => {
  vi.useRealTimers()
})

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function renderAt(search = '?ref=JEE100001') {
  return render(
    <MemoryRouter initialEntries={[`/register${search}`]}>
      <RegisterPage />
    </MemoryRouter>,
  )
}

/** The form element, for `[name=]` queries that roles cannot express. */
function form() {
  return document.querySelector('form')
}

function control(name) {
  return form().querySelector(`[name="${name}"]`)
}

/**
 * Fill every required field except the sponsor, which arrives pre-filled from
 * `?ref=` so the on-blur lookup does not have to be simulated.
 *
 * `fireEvent.change` rather than `user.type`, and that is a necessity rather
 * than a preference: `user.type` dispatches one event per character, so filling
 * ten fields costs several hundred events and pushed every test in this file
 * past the 5-second default timeout. The two are equivalent for a controlled
 * input — React maps both onto the same `onChange` — and nothing here is
 * asserting per-keystroke behaviour.
 */
function setValue(name, value) {
  fireEvent.change(control(name), { target: { value } })
}

function fillForm(overrides = {}) {
  const values = {
    full_name: 'Ananya Sharma',
    father_name: 'Rakesh Sharma',
    dob: '1995-04-12',
    gender: 'female',
    mobile: '9876543210',
    address: '12 MG Road, Kasturinagar',
    city: 'Rayagada',
    state: 'Odisha',
    pincode: '765001',
    pan: 'ABCDE1234F',
    ...overrides,
  }

  for (const [name, value] of Object.entries(values)) setValue(name, value)

  fireEvent.click(control('intended_leg'))
  fireEvent.click(control('accept_terms'))
  fireEvent.click(control('accept_single_id'))
}

/** The submit button, by its label, which is also an assertion that it is that. */
function sendOtpButton() {
  return screen.getByRole('button', { name: 'Send OTP' })
}

/** Wait for the sponsor pre-check to settle, which is what unlocks submission. */
async function sponsorConfirmed() {
  await waitFor(() => {
    expect(screen.getByText(/Sponsor:/)).toBeInTheDocument()
  })
}

/* -------------------------------------------------------------------------- */
/* Step one                                                                   */
/* -------------------------------------------------------------------------- */

describe('step one — the form', () => {
  it('has no password field, and no OTP field yet', async () => {
    renderAt()
    await sponsorConfirmed()

    expect(control('password')).toBeNull()
    expect(form().querySelector('input[type="password"]')).toBeNull()
    expect(screen.queryByText(/password/i)).toBeNull()

    // The code belongs to the second screen, which an unsubmitted form has not
    // reached.
    expect(control('otp')).toBeNull()
  })

  it('checks the sponsor and the placement with the two anon RPCs', async () => {
    renderAt('?ref=JEE100001&place=JEE100457&side=left')
    await sponsorConfirmed()

    await waitFor(() => {
      expect(rpc).toHaveBeenCalledWith('validate_sponsor', { p_member_code: 'JEE100001' })
    })
    await waitFor(() => {
      expect(rpc).toHaveBeenCalledWith('validate_placement', {
        p_sponsor_code: 'JEE100001',
        p_placement_code: 'JEE100457',
      })
    })

    // The confirmed placement is named back to the registrant, so they can see
    // the Member ID they typed was understood.
    expect(await screen.findByText(/Placing under/)).toBeInTheDocument()
    expect(screen.getByText('Lingaraj Sikha')).toBeInTheDocument()
  })

  it('checks a blank Placement ID as the sponsor, so the slot hints still work', async () => {
    renderAt()
    await sponsorConfirmed()

    // A blank Placement ID means "put me under my sponsor", so the node the
    // registrant will sit under IS the sponsor — and asking about it is what
    // lets the Position radio report free/taken either way.
    await waitFor(() => {
      expect(rpc).toHaveBeenCalledWith('validate_placement', {
        p_sponsor_code: 'JEE100001',
        p_placement_code: 'JEE100001',
      })
    })

    // ...but "Placing under: <your sponsor>" is not repeated under the sponsor
    // line, because that would be noise.
    expect(screen.queryByText(/Placing under/)).toBeNull()
  })

  it('reports which side is free, and describes the real spillover rule', async () => {
    const user = userEvent.setup()
    renderAt()
    await sponsorConfirmed()

    await waitFor(() => expect(screen.getByText('spot is free')).toBeInTheDocument())
    expect(screen.getByText('spot is taken')).toBeInTheDocument()

    // Left is free in the stub, so choosing it promises an exact placement.
    await user.click(control('intended_leg'))
    expect(await screen.findByText(/placed exactly there/)).toBeInTheDocument()

    // Right is taken, so choosing it must describe the WALK — down that same
    // side, member by member — and not "the first free slot", which is what the
    // hint used to say and is not what `resolve_placement` does.
    await user.click(form().querySelector('[name="intended_leg"][value="right"]'))
    expect(await screen.findByText(/next free spot below it on the right/)).toBeInTheDocument()
  })

  it('keeps submission disabled until everything is answered', async () => {
    renderAt()
    await sponsorConfirmed()

    expect(sendOtpButton()).toBeDisabled()

    fillForm()

    await waitFor(() => expect(sendOtpButton()).toBeEnabled())
  })

  it('refuses to submit while a declaration is unticked', async () => {
    renderAt()
    await sponsorConfirmed()

    fillForm()
    await waitFor(() => expect(sendOtpButton()).toBeEnabled())

    fireEvent.click(control('accept_single_id')) // untick it again

    await waitFor(() => expect(sendOtpButton()).toBeDisabled())
    expect(requestOtp).not.toHaveBeenCalled()
  })

  it('blocks submission when the two account numbers disagree', async () => {
    renderAt()
    await sponsorConfirmed()

    fillForm()
    await waitFor(() => expect(sendOtpButton()).toBeEnabled())

    // The bank section is collapsed, so it has to be opened first — which is
    // also the only way to reach the fields.
    fireEvent.click(screen.getByRole('button', { name: /Bank details/ }))

    setValue('bank_account', '123456789012')
    setValue('bank_account_confirm', '123456789099')

    await waitFor(() => expect(sendOtpButton()).toBeDisabled())

    // Matching them unblocks it again.
    setValue('bank_account_confirm', '123456789012')

    await waitFor(() => expect(sendOtpButton()).toBeEnabled())
  })

  it('sends one signInWithOtp carrying the whole payload, and no password', async () => {
    renderAt('?ref=JEE100001&place=JEE100457&side=left')
    await sponsorConfirmed()

    fillForm()
    await waitFor(() => expect(sendOtpButton()).toBeEnabled())
    fireEvent.click(sendOtpButton())

    await waitFor(() => expect(requestOtp).toHaveBeenCalledTimes(1))

    const [phone, options] = requestOtp.mock.calls[0]

    // E.164, because GoTrue matches an existing user on this exact string.
    expect(phone).toBe('+919876543210')
    expect(options.shouldCreateUser).toBe(true)

    const payload = options.data

    // The sponsor, the placement and the side — the three things the trigger
    // needs to place this member.
    expect(payload.sponsor_code).toBe('JEE100001')
    expect(payload.placement_code).toBe('JEE100457')
    expect(payload.intended_leg).toBe('left')

    // The declarations become a single acceptance plus the version, so the
    // server timestamps it with its own clock.
    expect(payload.declarations_accepted).toBe('true')
    expect(payload.terms_version).toBe(TERMS_VERSION)

    // Nothing that does not exist, and nothing registration has no business
    // setting: registration never places and never activates.
    for (const absent of [
      'password',
      'mother_name',
      'marital_status',
      'occupation',
      'bank_account_confirm',
      'accept_terms',
      'status',
      'member_code',
      'placement_parent_id',
      'leg',
    ]) {
      expect(payload, `payload carried ${absent}`).not.toHaveProperty(absent)
    }
  })

  it('stays on the form and keeps every value when the server refuses', async () => {
    requestOtp.mockResolvedValue({ error: { code: 'JV103' } })

    renderAt('?ref=JEE100001&place=JEE100457&side=left')
    await sponsorConfirmed()

    fillForm()
    await waitFor(() => expect(sendOtpButton()).toBeEnabled())
    fireEvent.click(sendOtpButton())

    // R14.16: the reason is displayed and nothing is refilled. A twenty-field
    // form that clears itself on a server error is a form people abandon.
    //
    // TWO copies of the message, and both are wanted: JV103 is field-scoped, so
    // it renders at the top of the page AND against the Placement ID control.
    // The panel is what an `aria-live` region announces; the inline copy is what
    // somebody scrolled down to the field reads.
    const shown = await screen.findAllByText(/not in your sponsor’s team/)
    expect(shown).toHaveLength(2)
    expect(control('full_name')).toHaveValue('Ananya Sharma')
    expect(control('pan')).toHaveValue('ABCDE1234F')

    // Still step one: no code field appeared, because no SMS was sent.
    expect(control('otp')).toBeNull()
  })

  it('puts a field-scoped server error against its own field', async () => {
    requestOtp.mockResolvedValue({ error: { code: 'JV105' } })

    renderAt()
    await sponsorConfirmed()

    fillForm()
    await waitFor(() => expect(sendOtpButton()).toBeEnabled())
    fireEvent.click(sendOtpButton())

    // JV105 is a duplicate PAN. `fieldFor` maps it to `pan`, so the message
    // lands on that control rather than only at the top of the page — which is
    // the difference between "fix this box" and "something is wrong somewhere".
    await waitFor(() => {
      expect(control('pan')).toHaveAttribute('aria-invalid', 'true')
    })
    expect(control('pan')).toHaveAccessibleDescription(/PAN is already registered/)
  })
})

/* -------------------------------------------------------------------------- */
/* Step two                                                                   */
/* -------------------------------------------------------------------------- */

describe('step two — the code', () => {
  /** Get to the verify screen. */
  async function reachVerifyStep() {
    renderAt()
    await sponsorConfirmed()
    fillForm()
    await waitFor(() => expect(sendOtpButton()).toBeEnabled())
    fireEvent.click(sendOtpButton())
    await screen.findByRole('heading', { name: 'Confirm your mobile number', level: 1 })
  }

  const otpField = () => document.querySelector('[name="otp"]')

  /** Type a code and submit it. */
  function submitCode(code) {
    fireEvent.change(otpField(), { target: { value: code } })
    fireEvent.click(screen.getByRole('button', { name: 'Verify & Register' }))
  }

  it('shows the masked number the code went to', async () => {
    await reachVerifyStep()

    // `+91 98XXXXX210` — enough for the applicant to recognise their own number
    // and catch a mistyped one, not enough to read off a shoulder.
    expect(screen.getByText(/Code sent to \+91 98XXXXX210/)).toBeInTheDocument()
  })

  it('offers a six-digit numeric code field wired for SMS autofill', async () => {
    await reachVerifyStep()

    const otp = otpField()
    expect(otp).toHaveAttribute('inputMode', 'numeric')
    expect(otp).toHaveAttribute('maxLength', '6')
    // The one token browsers and mobile keyboards use to offer the code straight
    // from the SMS notification.
    expect(otp).toHaveAttribute('autoComplete', 'one-time-code')

    // Focused on mount, so somebody who has just read the SMS can type straight
    // away. `waitFor` because the focus happens in an effect, one tick after the
    // element exists.
    await waitFor(() => expect(otpField()).toHaveFocus())
  })

  it('leaves no editable registration field on screen', async () => {
    await reachVerifyStep()

    // By now the `members` row EXISTS — GoTrue signed the number up before it
    // sent the message. Leaving the fields live would invite the applicant to
    // correct an answer that is no longer theirs to correct.
    for (const name of ['full_name', 'pan', 'sponsor_code', 'placement_code', 'intended_leg']) {
      expect(document.querySelector(`[name="${name}"]`), name).toBeNull()
    }
    expect(document.querySelector('[name="password"]')).toBeNull()
  })

  it('refuses a code that is not six digits, without calling the server', async () => {
    await reachVerifyStep()

    submitCode('123')

    expect(await screen.findByText('The code is 6 digits.')).toBeInTheDocument()
    expect(verifyOtp).not.toHaveBeenCalled()
  })

  it('verifies a correct code and shows the Member ID', async () => {
    await reachVerifyStep()

    submitCode('123456')

    await waitFor(() => expect(verifyOtp).toHaveBeenCalledWith('+919876543210', '123456'))

    expect(await screen.findByRole('heading', { name: 'Welcome to Jeevon', level: 1 })).toBeInTheDocument()
    expect(screen.getByText('JEE100123')).toBeInTheDocument()

    // Read back through `session_state()`, because the Member ID is allocated by
    // a trigger inside GoTrue's insert and the verify response carries only the
    // auth user.
    expect(rpc).toHaveBeenCalledWith('session_state')

    // Registration does not activate: the panel says so rather than implying a
    // live account.
    expect(screen.getByText('Pending activation')).toBeInTheDocument()

    // No second registration write — step two only confirms the handset.
    expect(requestOtp).toHaveBeenCalledTimes(1)
  })

  it('reports a wrong code and clears the field for another try', async () => {
    verifyOtp.mockResolvedValue({ error: { code: 'otp_expired' } })

    await reachVerifyStep()
    submitCode('000000')

    // GoTrue returns `otp_expired` for a stale code AND a mistyped one, and that
    // conflation is helpful rather than vague: either way the remedy is a fresh
    // code.
    expect(await screen.findByText(/wrong or has expired/)).toBeInTheDocument()
    expect(otpField()).toHaveValue('')
    expect(screen.queryByRole('heading', { name: 'Welcome to Jeevon' })).toBeNull()
  })

  it('reports too many attempts distinctly from a wrong code', async () => {
    verifyOtp.mockResolvedValue({ error: { code: 'over_request_rate_limit' } })

    await reachVerifyStep()
    submitCode('000000')

    expect(await screen.findByText(/Too many attempts/)).toBeInTheDocument()
  })

  it('starts the resend disabled, with a countdown that ticks', async () => {
    await reachVerifyStep()

    // Disabled with a visible countdown, so the applicant knows why rather than
    // pressing a dead button. Every resend is an SMS Jeevon pays Twilio for.
    expect(screen.getByRole('button', { name: /Resend OTP in 30s/ })).toBeDisabled()

    // Real timers, and only one tick is waited for: that the countdown MOVES is
    // the behaviour worth proving here. Reaching zero is the next test, which
    // can fast-forward because it has nothing async left to settle.
    await waitFor(
      () => expect(screen.getByRole('button', { name: /Resend OTP in 29s/ })).toBeDisabled(),
      { timeout: 3000 },
    )

    expect(requestOtp).toHaveBeenCalledTimes(1)
  })

  it('re-sends to the same number once the countdown reaches zero', async () => {
    // FAKE TIMERS FROM BEFORE THE FIRST RENDER, and that ordering is the whole
    // reason this test is shaped differently from its neighbours.
    // `vi.useFakeTimers()` replaces `setTimeout` but does NOT adopt timers that
    // are already pending — so installing it after the verify screen mounted
    // left the first one-second tick on the real clock, the countdown never
    // advanced, and the button never became enabled.
    //
    // The cost is that `waitFor` cannot be used to settle the RPC stubs (it
    // races the fake clock), so the promises are flushed explicitly instead.
    vi.useFakeTimers()

    /**
     * Advance the fake clock and let React finish the work it schedules.
     *
     * `act` is not optional here. Each tick of the countdown is
     * timer -> setState -> re-render -> effect -> next timer, and without `act`
     * React's work loop never runs between the timers, so the clock jumps 31
     * seconds while `cooldown` stays at 30.
     */
    const flush = async (ms = 0) => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms)
      })
    }

    renderAt()

    // The sponsor and placement pre-checks are two awaited RPCs plus their
    // state updates, so several ticks are needed before the form unlocks.
    for (let i = 0; i < 6; i += 1) await flush()
    expect(screen.getByText(/Sponsor:/)).toBeInTheDocument()

    fillForm()
    await flush()

    const submit = sendOtpButton()
    expect(submit, 'the form never unlocked, so the flush count is too low').toBeEnabled()

    fireEvent.click(submit)
    // `findBy*` and `waitFor` are off limits for the rest of this test: both
    // poll on a timer, and the timer is the thing being controlled. Explicit
    // flushes instead.
    await flush()
    await flush()

    expect(
      screen.getByRole('heading', { name: 'Confirm your mobile number', level: 1 }),
    ).toBeInTheDocument()

    expect(screen.getByRole('button', { name: /Resend OTP in 30s/ })).toBeDisabled()

    // One second at a time, not one 31-second jump. Each tick of the countdown
    // is timer -> setState -> re-render -> effect -> NEXT timer, and the effect
    // that schedules the next timer only runs when React flushes — which `act`
    // does at the end of each call. A single big advance fires the one pending
    // timer and then has nothing left to fire, because the replacement had not
    // been scheduled yet.
    for (let second = 0; second < RESEND_SECONDS + 1; second += 1) {
      await flush(1000)
    }

    const ready = screen.getByRole('button', { name: 'Resend OTP' })
    expect(ready).toBeEnabled()

    fireEvent.click(ready)
    await flush()

    // Same number, and `shouldCreateUser: true` again — harmlessly, because
    // GoTrue finds the existing unconfirmed user and re-sends rather than
    // inserting a second one. No second Member ID is issued.
    expect(requestOtp).toHaveBeenCalledTimes(2)
    expect(requestOtp.mock.calls[1][0]).toBe('+919876543210')
    // No payload on a resend: the profile was written at step one and must not
    // be sent again.
    expect(requestOtp.mock.calls[1][1].data).toBeUndefined()

    // And the countdown restarts.
    expect(screen.getByRole('button', { name: /Resend OTP in 30s/ })).toBeDisabled()
  })

  it('goes back to the form, with the answers intact, on "Change number"', async () => {
    await reachVerifyStep()

    fireEvent.click(screen.getByRole('button', { name: 'Change number' }))

    expect(
      await screen.findByRole('heading', { name: 'Register as a distributor', level: 1 }),
    ).toBeInTheDocument()

    // The values survive, so changing one digit of the number does not mean
    // refilling the form.
    expect(control('full_name')).toHaveValue('Ananya Sharma')
    expect(control('mobile')).toHaveValue('9876543210')
    expect(control('otp')).toBeNull()
  })
})
