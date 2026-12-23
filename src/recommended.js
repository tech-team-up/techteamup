// Services we recommend for the connections that only work with certain services (and, for email,
// the one we use ourselves, though any SMTP account works). Shown on each card in Admin settings >
// Connections and on techteamup.com/docs/settings-and-connections/#recommended.
//
// affiliate: true only for a link that really is our affiliate link. Those links earn us a small
// commission when someone signs up through them, which helps fund TechTeamUp, and are marked as such
// (one line on the card says so, and the link carries rel="sponsored"). Recommend a service on its
// merits; whether it pays us never decides what is listed.
//
// legal: a trademark line the service's affiliate terms ask for, word for word, shown under the list.
export const RECOMMENDED = Object.freeze({
  email: {
    note: 'Any SMTP account works, including a mailbox you already have, such as Google Workspace or Microsoft 365.',
    list: [{ name: 'Emailit', url: 'https://dash.emailit.com/?ref=SAASPIC', why: 'The sending service we use for our own sites and apps. SMTP and an API, pay as you go.', ours: true, affiliate: true }],
  },
  transcribe: {
    note: 'Your own Whisper costs nothing to run. These are the hosted services we recommend.',
    list: [
      { name: 'Deepgram', url: 'https://deepgram.com/', why: 'What our calls use for hearing. New accounts start with free credit.', ours: true, affiliate: false },
      { name: 'Groq', url: 'https://groq.com/', why: 'Hosted Whisper through the OpenAI-style API.', ours: false, affiliate: false },
    ],
  },
  voice: {
    note: 'These are what our own calls use.',
    list: [
      { name: 'Claude', url: 'https://claude.com/', why: 'The model the call talks with, through a Claude login on the machine or an Anthropic API key.', ours: true, affiliate: false },
      { name: 'Deepgram', url: 'https://deepgram.com/', why: 'Hears the caller, typing up what they say as they speak.', ours: true, affiliate: false },
      { name: 'ElevenLabs', url: 'https://try.elevenlabs.io/1eucvdb6n24c', why: 'The voice the agent speaks with. TechTeamUp is an independent affiliate of ElevenLabs and may receive compensation for referrals.', ours: true, affiliate: true, legal: 'ElevenLabs and the ElevenLabs logo are registered trademarks or trademarks of ElevenLabs, Inc. Used with permission. TechTeamUp is not sponsored by, endorsed by, or affiliated with ElevenLabs except as an independent participant in the ElevenLabs Creator Affiliate Program.' },
    ],
  },
});

// The one line every card with an affiliate link shows.
export const AFFILIATE_NOTE = 'Links marked "our link" are affiliate links. If you sign up through one we earn a small commission, at no extra cost to you, which helps keep TechTeamUp free and open source.';
