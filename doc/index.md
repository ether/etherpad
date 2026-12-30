---
# https://vitepress.dev/reference/default-theme-home-page
layout: home

hero:
  name: "Etherpad"
  text: "Next generation collaborative document editing"
  tagline: Make your documents come alive
  image:
    src: /favicon.ico
    alt: Etherpad hero image
  actions:
    - theme: brand
      text: Install
      link: /install
    - theme: alt
      text: Configuration
      link: /configuration
    - theme: alt
      text: API documentation
      link: /api/
    - theme: alt
      text: Plugin catalogue
      link: /plugins
    - theme: alt
      text: Security
      link: /security
features:
  - icon: ⚡️
    title: Real-time editing
    details: Collaborate with others in real-time. See changes as they happen in an instant
  - icon: 🛠️
    title: Extensible plugin framework
    details: Add new features to Etherpad with plugins. Create your own or use existing ones
  - icon: 💬
    title: Real-time chat
    details: Communicate with others while editing. Discuss changes and share ideas
  - icon: 📝
    title: Rich text editing
    details: Format text, add images, and more. Create beautiful documents with ease
  - icon: 🌐
    title: Multi-language support
    details: Use Etherpad in your preferred language. Localize the interface and documents
  - icon: 📦
    title: Easy to install
    details: Desktop app, apt, Docker or Node.js. Pick the install that suits you
---

# Etherpad — the editor for documents that matter

> Real-time collaborative editing where authorship is the default, your server is the only server, and you decide what AI (if any) ever touches your text.

![Etherpad in action: several people editing one document, each in their own colour](/etherpad_demo.gif)

Since 2009, Etherpad has been trusted with documents that matter:

- **[Plugins](/plugins)**: extend it without forking.
- **105 languages**: translated by a global community.
- **Thousands of instances**: from Raspberry Pis to data centres.
- **Millions of users**: Wikimedia, governments, schools.

[Why Etherpad?](/why-etherpad) gives an honest comparison with the alternatives.
[About](/about) explains why Etherpad exists and what it won't do.

## Three things that make Etherpad different

### Authorship is the product

Every keystroke is attributed to its author. Every revision is preserved. The timeslider lets you scrub through a document's entire history, character by character, watching it come into being. Author colours make collaboration visible at a glance, not buried in a menu. Other editors hide the history. Etherpad's history is the point.

### Sovereignty is the default

Etherpad runs on your server, under your governance. No telemetry. No upsells. No silent updates that change the deal. The code is Apache 2.0. The data format is open. Full data export is built in. The history is yours, your users' and your institution's, never a third party's. See [Privacy](/privacy) for what Etherpad stores and logs.

### Malleability is structural

Etherpad ships small and grows with you. [Plugins](/plugins) add comments, images, tables, drawing, video chat, maths, code highlighting, OAuth/LDAP/OpenID login and more, including AI on your terms: pointed at the model you choose, running on infrastructure you control. SaaS competitors decide for you. Etherpad lets you decide.

You don't need to set up a server to try it. Pick one of the [public instances](https://scanner.etherpad.org) run by friendly people around the world. They are run by third parties, not by the Etherpad Foundation.

## Who uses Etherpad

For more than a decade, Etherpad has quietly underpinned the documents that matter to:

- **Wikimedia Foundation**: collaborative drafting across editor communities.
- **Public-sector institutions across the EU**: including organisations that legally cannot use US-cloud SaaS for sovereignty and GDPR reasons.
- **Universities and schools worldwide**: including places where Google Workspace is no longer allowed in education.
- **Civic-tech and democratic-deliberation projects**: citizen assemblies, participatory budgeting, public consultations.
- **Newsrooms and investigative journalism teams**: where authorship and editing history matter for legal and editorial integrity.
- **[Tens of thousands of self-hosted instances](https://scanner.etherpad.org)**: run by IT teams who chose Etherpad because it is theirs.

## AI on your terms, or not at all

Most editors decided AI for you. They added it to the toolbar, turned it on by default and sent your text to a model you can't choose, on infrastructure you can't audit, under terms you didn't write.

**Etherpad doesn't.**

AI in Etherpad is a **plugin you install**, pointed at the model you choose, running on infrastructure you control, through code you can audit. You can swap providers. You can run a local model. You can turn it off. Or you can never turn it on.

For regulated industries, the public sector, journalism, healthcare, law, and anyone who cannot send their documents to a third-party model, this isn't a nice-to-have. It's the only acceptable posture.

[Browse the plugins →](/plugins)

## Add features

Etherpad is very customisable through [plugins](/plugins).

![A pad with many plugins enabled](/etherpad_full_features.png)

## Change how it looks

![Etherpad switching between dark, light, super light and super dark skins](/etherpad_skin_variants.gif)

See [Skins](/skins) for how to change the look.

## More from Etherpad

Etherpad is more than the editor. The Foundation maintains a family of official apps, clients and tools, plus a large plugin ecosystem, to help you extend, run, embed and scale Etherpad.

<EcosystemGrid />

## How to help

Etherpad is maintained by a small volunteer team and depends on contributions. Pick the way that suits you.

### Contribute code, docs, translations or plugins

Bug fixes, new plugins, documentation and translations are all welcome. Read the [contributor guide](https://github.com/ether/etherpad/blob/develop/CONTRIBUTING.md), or browse [the wiki](https://github.com/ether/etherpad/wiki). Fork the [repository](https://github.com/ether/etherpad), branch off `develop` and open a pull request against `ether/develop`. `master` tracks stable releases.

### Become a maintainer

We are actively looking for maintainers with experience in Node.js, real-time systems or institutional collaboration tooling. Open an [issue](https://github.com/ether/etherpad/issues) or contact [John McLear](https://github.com/JohnMcLear) to start a conversation.

### Use Etherpad and tell people

One of the most useful things you can do is run an instance, recommend it to your team, school or institution, and write about how you use it. A generation of decision-makers grew up after Etherpad's first wave of fame. Word of mouth keeps the project alive.

## Get in touch

- [Discord](https://discord.gg/gGJKrAnDvY)
- [@EtherpadOrg](https://twitter.com/etherpadorg)
- [contact@etherpad.org](mailto:contact@etherpad.org)
- [GitHub repository](https://github.com/ether/etherpad) and [issue tracker](https://github.com/ether/etherpad/issues)

## Thanks

Many people, companies and organisations have contributed to Etherpad. We'd like to thank them all.

Our thanks also go to the tens of thousands of developers and organisations who created the modules we depend on, or helped in some other way to make Etherpad possible as open source.

And thank you. Whether you've built features or plugins, run an instance, or simply use Etherpad, you make it what it is.
