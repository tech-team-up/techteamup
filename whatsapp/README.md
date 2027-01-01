# The WhatsApp reader

A small program beside TechTeamUp that holds the WhatsApp links. It reads the chats people tick on My settings > WhatsApp and has no call that sends, replies, reacts or marks as read.

It links as WhatsApp Web does, through [Baileys](https://github.com/WhiskeySockets/Baileys). **WhatsApp's terms don't allow this, even to read, and it can restrict or close the account.** Everyone is told so before they link, and has to agree.

    whatsapp/setup.sh            # installs it here
    whatsapp/setup.sh --service  # the same, then makes the shared key and starts it as a service
    TTU_NAME=mine whatsapp/setup.sh --service  # for an install under another name (install.sh --name mine)

Then restart TechTeamUp. My settings has a WhatsApp card from then on.

- Its data is in `~/.local/share/techteamup-whatsapp` (your install's own name in place of `techteamup`), or where `WHATSAPP_READER_DIR` in `whatsapp.env` says, one folder a link, readable by this user only: the link's keys and the messages of the ticked chats. The app's nightly backup leaves it out. Anyone with that folder can read those chats and act as that link, so copy it nowhere.
- Only ticked chats are kept: their names and words. The names of the others are held in memory so they can be offered, and are gone when the program stops. A chat is offered again when its next message comes. The link's own files hold keys: some about nobody, and the ones that open people's messages, under scrambled names that don't show whose they are. Every other record the library keeps (address book, who wrote when, tokens, devices) stays in memory.
- The link receives every message the account does. One from a chat that isn't ticked is dropped without being saved. Messages that arrive while someone is still choosing wait in memory for half an hour at most.
- Unlinking tells WhatsApp, then deletes the folder.
- An assistant that can run commands as this same user could open the folder. Where assistants run on this machine, give the reader a user of its own.
