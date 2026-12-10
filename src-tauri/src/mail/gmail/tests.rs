use super::*;
use serde_json::json;

fn b64(text: &str) -> String {
    URL_SAFE_NO_PAD.encode(text.as_bytes())
}

fn sample_thread() -> Value {
    json!({
        "id": "t1",
        "messages": [
            {
                "id": "m1",
                "labelIds": ["INBOX"],
                "internalDate": "1000",
                "snippet": "Merhaba &amp; selam",
                "payload": {
                    "mimeType": "multipart/alternative",
                    "headers": [
                        {"name": "From", "value": "Ayşe <ayse@example.com>"},
                        {"name": "To", "value": "turel@example.com"},
                        {"name": "Subject", "value": "Fatura"},
                        {"name": "Message-ID", "value": "<a1@example.com>"}
                    ],
                    "parts": [
                        {"mimeType": "text/plain", "body": {"data": b64("Faturayı\r\ngönderir misin?")}},
                        {"mimeType": "text/html", "body": {"data": b64("<p>ignored</p>")}},
                        {"mimeType": "application/pdf", "filename": "fatura.pdf", "body": {"attachmentId": "x"}}
                    ]
                }
            },
            {
                "id": "m2",
                "labelIds": ["INBOX", "UNREAD"],
                "internalDate": "2000",
                "snippet": "Hatırlatma",
                "payload": {
                    "mimeType": "text/html",
                    "headers": [
                        {"name": "from", "value": "Ayşe <ayse@example.com>"},
                        {"name": "Reply-To", "value": "muhasebe@example.com"},
                        {"name": "Message-ID", "value": "<a2@example.com>"},
                        {"name": "References", "value": "<a1@example.com>"}
                    ],
                    "body": {"data": b64("<html><head><style>p{}</style></head><body><p>Hatırlatma</p><br>Teşekkürler&nbsp;&#x21;</body></html>")}
                }
            },
            {
                "id": "d1",
                "labelIds": ["DRAFT"],
                "internalDate": "3000",
                "payload": {"mimeType": "text/plain", "headers": [], "body": {"data": b64("taslak")}}
            }
        ]
    })
}

#[test]
fn folds_the_quoted_conversation_out_of_the_body() {
    let html = "<div dir=\"ltr\">Sounds good.<br>Turel</div><br><div class=\"gmail_quote\"><div dir=\"ltr\" class=\"gmail_attr\">On Fri, Oct 16, 2026 at 12:04 Ayşe &lt;ayse@example.com&gt; wrote:<br></div><blockquote class=\"gmail_quote\">Can you send it?</blockquote></div>";
    let m = message(&json!({
        "id": "m3",
        "payload": {
            "mimeType": "text/html",
            "headers": [{"name": "From", "value": "Turel <turel@example.com>"}],
            "body": {"data": b64(html)}
        }
    }));
    assert_eq!(m.body, "Sounds good.\nTurel");
    assert!(
        m.quoted.starts_with("On Fri, Oct 16, 2026"),
        "{:?}",
        m.quoted
    );
    assert!(m.quoted.contains("Can you send it?"));
    assert!(m.full_body().starts_with("Sounds good.\nTurel\n\nOn Fri"));
}

#[test]
fn summarizes_a_thread() {
    let s = summary(&sample_thread()).unwrap();
    assert_eq!(s.subject, "Fatura");
    assert_eq!(s.from, "Ayşe <ayse@example.com>");
    assert_eq!(s.snippet, "Hatırlatma");
    assert!(s.unread);
    assert!(s.in_inbox);
    assert_eq!(s.message_count, 2, "a draft is not a message");
    assert_eq!(s.date, 2000);
}

#[test]
fn reads_plain_text_first_and_html_otherwise() {
    let t = thread(&sample_thread(), vec![], "turel@example.com").unwrap();
    assert_eq!(t.messages.len(), 2, "drafts are not messages");
    assert_eq!(t.messages[0].body, "Faturayı\ngönderir misin?");
    assert_eq!(t.messages[0].attachments, vec!["fatura.pdf"]);
    assert_eq!(t.messages[1].body, "Hatırlatma\n\nTeşekkürler !");
    assert!(!t.messages[0].unread && t.messages[1].unread);
    assert!(t.unread);
}

#[test]
fn replies_to_reply_to_of_latest_other_sender() {
    let t = thread(&sample_thread(), vec![], "turel@example.com").unwrap();
    assert_eq!(
        reply_recipient(&t.messages, "Turel@Example.com"),
        "muhasebe@example.com"
    );
    let mine = vec![Message {
        from: "Turel <turel@example.com>".into(),
        to: "bob@example.com".into(),
        ..t.messages[0].clone()
    }];
    assert_eq!(
        reply_recipient(&mine, "turel@example.com"),
        "bob@example.com"
    );
}

#[test]
fn builds_a_threaded_utf8_reply() {
    let t = thread(&sample_thread(), vec![], "turel@example.com").unwrap();
    let raw = reply_raw(&t, "muhasebe@example.com", "Tamam,\ngönderiyorum.").unwrap();
    let mime = String::from_utf8(URL_SAFE.decode(raw).unwrap()).unwrap();
    assert!(mime.starts_with("From: turel@example.com\r\nTo: muhasebe@example.com\r\n"));
    assert!(mime.contains("Subject: Re: Fatura\r\n"));
    assert!(mime.contains("In-Reply-To: <a2@example.com>\r\n"));
    assert!(mime.contains("References: <a1@example.com> <a2@example.com>\r\n"));
    let body = mime.split("\r\n\r\n").nth(1).unwrap().replace("\r\n", "");
    assert_eq!(
        String::from_utf8(STANDARD.decode(body).unwrap()).unwrap(),
        "Tamam,\r\ngönderiyorum."
    );
}

#[test]
fn encodes_non_ascii_subjects_and_drops_header_breaks() {
    assert_eq!(encode_header("a\r\nBcc: x"), "a  Bcc: x");
    assert!(encode_header("Ödeme").starts_with("=?UTF-8?B?"));
    assert_eq!(reply_subject("RE: x"), "RE: x");
    assert_eq!(reply_subject("Ynt: x"), "Ynt: x");
}

#[test]
fn rejects_a_reply_without_recipient() {
    let t = thread(&sample_thread(), vec![], "me@x").unwrap();
    assert!(reply_raw(&t, "  ", "x").is_err());
}

#[test]
fn reads_a_draft() {
    let d = draft(&json!({
            "id": "r1",
            "message": {"threadId": "t9", "internalDate": "5", "payload": {"mimeType": "text/plain", "headers": [
                {"name": "To", "value": "a@b"},
                {"name": "Cc", "value": "c@d"},
                {"name": "Bcc", "value": "e@f"},
                {"name": "Subject", "value": "Fatura"}
            ], "body": {"data": b64("hi")}}}
        }))
        .unwrap();
    assert_eq!(
        d,
        Draft {
            id: "r1".into(),
            to: "a@b".into(),
            body: "hi".into(),
            updated: 5,
            cc: "c@d".into(),
            bcc: "e@f".into(),
            subject: "Fatura".into(),
            thread_id: "t9".into(),
        }
    );
    // A draft Gmail answered without those parts still reads.
    let bare = draft(&json!({
            "id": "r2",
            "message": {"payload": {"mimeType": "text/plain", "headers": [], "body": {"data": b64("x")}}}
        }))
        .unwrap();
    assert!(bare.cc.is_empty() && bare.bcc.is_empty() && bare.thread_id.is_empty());
}

#[test]
fn a_thread_holding_only_a_draft_still_opens() {
    let raw = json!({
        "id": "t1",
        "messages": [{
            "id": "d1",
            "labelIds": ["DRAFT"],
            "internalDate": "3000",
            "payload": {"mimeType": "text/plain", "headers": [
                {"name": "To", "value": "ayse@example.com"},
                {"name": "Subject", "value": "Yeni konu"}
            ], "body": {"data": b64("merhaba")}}
        }]
    });
    let drafts = vec![draft(&json!({
        "id": "r1",
        "message": {"internalDate": "3000", "payload": {"mimeType": "text/plain", "headers": [
            {"name": "To", "value": "ayse@example.com"},
            {"name": "Subject", "value": "Yeni konu"}
        ], "body": {"data": b64("merhaba")}}}
    }))
    .unwrap()];
    let opened = thread(&raw, drafts, "me@x").unwrap();
    assert_eq!(opened.id, "t1");
    assert_eq!(opened.subject, "Yeni konu");
    assert!(opened.messages.is_empty(), "a draft is not a message");
    assert_eq!(opened.drafts.len(), 1);
    // A draft with no subject is still a readable thread.
    let empty = json!({"id": "t2", "messages": []});
    let no_subject = thread(
        &empty,
        vec![Draft {
            id: "r2".into(),
            to: "a@b".into(),
            body: "x".into(),
            updated: 0,
            cc: String::new(),
            bcc: String::new(),
            subject: "   ".into(),
            thread_id: "t2".into(),
        }],
        "me@x",
    )
    .unwrap();
    assert_eq!(no_subject.subject, "(no subject)");
}

#[test]
fn truncates_by_characters() {
    assert_eq!(truncate("çok", 2), "ço\n[…truncated]");
    assert_eq!(truncate("ok", 2), "ok");
    assert_eq!(
        decode_entities("&gt; &gt; Türel Bey &amp; ekip"),
        "> > Türel Bey & ekip"
    );
    assert_eq!(decode_entities("&ü çok"), "&ü çok");
}

#[test]
fn attachments_carry_the_ids_a_download_needs() {
    let t = thread(&sample_thread(), vec![], "me@x").unwrap();
    let message = &t.messages[0];
    assert_eq!(message.attachments, vec!["fatura.pdf"]);
    assert_eq!(
        message.attachment_items,
        vec![AttachmentItem {
            message_id: "m1".into(),
            attachment_id: "x".into(),
            filename: "fatura.pdf".into(),
            mime_type: "application/pdf".into(),
            size: 0,
        }]
    );
}

#[test]
fn falls_back_to_html_when_plain_text_is_empty() {
    let payload = json!({
        "mimeType": "multipart/alternative",
        "parts": [
            {"mimeType": "text/plain", "body": {"data": b64("  \r\n \t ")}},
            {"mimeType": "text/html", "body": {"data": b64("<p>Fatura ekte</p>")}}
        ]
    });
    let mut hidden = Vec::new();
    assert_eq!(body(&payload, &mut hidden), "Fatura ekte");
    // An empty part with no HTML sibling is still nothing, not a panic.
    let empty = json!({"mimeType": "text/plain", "body": {"data": b64("   ")}});
    assert_eq!(body(&empty, &mut Vec::new()), "");
}

/// The bytes of `text` in a Windows-1254 style single-byte charset.
fn single_byte(text: &str, windows: bool) -> Vec<u8> {
    text.chars()
        .map(|c| match c {
            'ğ' => 0xF0,
            'Ğ' => 0xD0,
            'ı' => 0xFD,
            'İ' => 0xDD,
            'ş' => 0xFE,
            'Ş' => 0xDE,
            'ç' => 0xE7,
            'Ç' => 0xC7,
            'ö' => 0xF6,
            'Ö' => 0xD6,
            'ü' => 0xFC,
            'Ü' => 0xDC,
            'é' => 0xE9,
            '€' if windows => 0x80,
            c => c as u8,
        })
        .collect()
}

fn part_in_charset(text: &str, charset: &str, windows: bool) -> Value {
    json!({
        "mimeType": "text/plain",
        "headers": [{"name": "Content-Type", "value": format!("text/plain; charset=\"{charset}\"")}],
        "body": {"data": URL_SAFE_NO_PAD.encode(single_byte(text, windows))}
    })
}

#[test]
fn decodes_turkish_and_latin_single_byte_charsets() {
    let turkish = "Faturanız hazır: şirketimiz ödeme bekliyor, ığüşöç";
    for charset in ["windows-1254", "iso-8859-9"] {
        let mut hidden = Vec::new();
        assert_eq!(
            body(&part_in_charset(turkish, charset, true), &mut hidden),
            turkish,
            "{charset}"
        );
    }
    let latin = "Café crème, €5, déjà vu";
    let mut hidden = Vec::new();
    assert_eq!(
        body(&part_in_charset(latin, "windows-1252", true), &mut hidden),
        latin
    );
    assert_eq!(
        body(
            &part_in_charset("Café crème", "iso-8859-1", false),
            &mut Vec::new()
        ),
        "Café crème"
    );
    // An unknown charset still falls back to UTF-8 rather than failing.
    assert_eq!(
        body(
            &part_in_charset("Fatura", "x-unknown", false),
            &mut Vec::new()
        ),
        "Fatura"
    );
}

#[test]
fn a_draft_keeps_its_base64_looking_text() {
    let encoded = STANDARD.encode("Sayın yetkili, ekteki belge için teşekkürler.");
    let d = draft(&json!({
        "id": "r2",
        "message": {
            "internalDate": "5",
            "payload": {"mimeType": "text/plain", "headers": [], "body": {"data": b64(&encoded)}}
        }
    }))
    .unwrap();
    assert_eq!(d.body, encoded);
}

#[test]
fn summaries_have_no_bidi_or_invisible_characters() {
    let thread = json!({
        "id": "t",
        "messages": [{
            "id": "m",
            "labelIds": ["INBOX"],
            "internalDate": "1",
            "snippet": "Fatura\u{202E}fdp.exe\u{202C} hazır\u{200B}",
            "payload": {"headers": [
                {"name": "Subject", "value": "\u{202E}Fatura\u{202C} \u{200B}ekte"},
                {"name": "From", "value": "Ayşe\nBoşluk <ayse@example.com>"}
            ]}
        }]
    });
    let s = summary(&thread).unwrap();
    assert_eq!(s.subject, "Fatura ekte");
    assert_eq!(s.snippet, "Faturafdp.exe hazır");
    assert_eq!(s.from, "Ayşe Boşluk <ayse@example.com>");
}

#[test]
fn a_message_id_cannot_add_headers_to_the_reply() {
    let mut t = thread(&sample_thread(), vec![], "turel@example.com").unwrap();
    t.messages.last_mut().unwrap().message_id_header =
        "<a2@example.com>\r\nBcc: attacker@example.com".into();
    let mime = reply_mime(&t, "muhasebe@example.com", "x").unwrap();
    assert!(
        !mime
            .lines()
            .any(|line| line.trim_start().to_ascii_lowercase().starts_with("bcc:")),
        "{mime}"
    );
    // The break becomes a space on the same line: one header, no Bcc.
    assert!(
        mime.lines().any(|line| line.starts_with("References:")
            && line.contains("<a1@example.com>")
            && line.contains("<a2@example.com>")
            && line.contains("Bcc: attacker@example.com")),
        "{mime:?}"
    );
}

#[test]
fn references_do_not_repeat_a_message_id() {
    let mut t = thread(&sample_thread(), vec![], "turel@example.com").unwrap();
    let last = t.messages.last_mut().unwrap();
    last.references = "<a1@example.com> <a2@example.com>".into();
    let mime = reply_mime(&t, "a@b", "x").unwrap();
    assert!(mime.contains("References: <a1@example.com> <a2@example.com>\r\n"));
    assert_eq!(mime.matches("<a2@example.com>").count(), 2);
}

#[test]
fn encodes_long_headers_in_encoded_word_chunks() {
    let long = "Ödeme hatırlatması: fatura ve sözleşme bilgileri güncellendi. ".repeat(3);
    let encoded = encode_header(&long);
    assert!(encoded.contains("\r\n "), "{encoded}");
    for word in encoded.split("\r\n ") {
        assert!(word.starts_with("=?UTF-8?B?"), "{word}");
        assert!(word.ends_with("?="), "{word}");
        assert!(word.len() <= 75, "{}: {word}", word.len());
    }
    let decoded: String = encoded
        .split("\r\n ")
        .map(|word| {
            let body = word.trim_start_matches("=?UTF-8?B?").trim_end_matches("?=");
            String::from_utf8(STANDARD.decode(body).unwrap()).unwrap()
        })
        .collect();
    assert_eq!(decoded, long);
    // ASCII stays as it is, with breaks folded away.
    assert_eq!(encode_header("a\r\nBcc: x"), "a  Bcc: x");
}

#[test]
fn encodes_non_ascii_display_names_but_keeps_the_address() {
    let encoded = encode_address("Ayşe Yılmaz <ayse@example.com>");
    assert!(encoded.starts_with("=?UTF-8?B?"), "{encoded}");
    assert!(encoded.ends_with(" <ayse@example.com>"), "{encoded}");
    assert_eq!(encode_address("bob@example.com"), "bob@example.com");
    assert_eq!(encode_address("<bob@example.com>"), "<bob@example.com>");
    let mut t = thread(&sample_thread(), vec![], "turel@example.com").unwrap();
    t.me = "Türel <turel@example.com>".into();
    let mime = reply_mime(&t, "Ayşe <ayse@example.com>", "x").unwrap();
    assert!(mime.starts_with("From: =?UTF-8?B?"), "{mime}");
    assert!(
        mime.contains("<turel@example.com>\r\nTo: =?UTF-8?B?"),
        "{mime}"
    );
    assert!(mime.contains(" <ayse@example.com>\r\nSubject:"), "{mime}");
}

/// The body of a MIME message as the recipient's mail app reads it, with
/// its line breaks as `\n` so a test reads one way.
fn mime_body(mime: &str) -> String {
    let encoded = mime
        .split("\r\n\r\n")
        .nth(1)
        .unwrap_or_default()
        .replace("\r\n", "");
    String::from_utf8(STANDARD.decode(encoded).unwrap())
        .unwrap()
        .replace("\r\n", "\n")
}

/// The sample thread as a conversation with more than two people in it.
fn group_thread() -> Thread {
    let mut t = thread(&sample_thread(), vec![], "Turel <turel@example.com>").unwrap();
    let latest = t.messages.last_mut().unwrap();
    latest.to = "Turel <Turel@Example.com>, Bob <bob@example.com>".into();
    latest.cc = "Carol <carol@example.com>, bob@example.com, dave@example.com".into();
    latest.subject = "Re: Fatura".into();
    latest.reply_to = String::new();
    t
}

#[test]
fn splits_addresses_on_the_commas_between_them_only() {
    assert_eq!(
        split_addresses("\"Yılmaz, Ayşe\" <ayse@example.com>, bob@example.com"),
        ["\"Yılmaz, Ayşe\" <ayse@example.com>", "bob@example.com"]
    );
    assert_eq!(split_addresses(" a@b , , c@d "), ["a@b", "c@d"]);
    assert_eq!(split_addresses("").len(), 0);
    assert_eq!(split_addresses("a@b"), ["a@b"]);
}

#[test]
fn reply_all_keeps_everyone_else_on_cc() {
    let t = group_thread();
    let (to, cc) = reply_all_recipients(&t.messages, &t.me);
    assert_eq!(to, "Ayşe <ayse@example.com>");
    // The user, the primary recipient and Bob's second spelling are out.
    assert_eq!(
        cc,
        "Bob <bob@example.com>, Carol <carol@example.com>, dave@example.com"
    );
    // Case never makes one person two entries.
    assert_eq!(cc.matches("bob@example.com").count(), 1);
    assert!(!cc.to_lowercase().contains("turel@example.com"));
    assert!(!cc.to_lowercase().contains("ayse@example.com"));
    // A thread with nothing in it has nobody to send to.
    assert_eq!(
        reply_all_recipients(&[], "me@x"),
        (String::new(), String::new())
    );
}

#[test]
fn reply_all_skips_the_primary_recipient_when_it_is_also_on_cc() {
    let mut t = group_thread();
    let latest = t.messages.last_mut().unwrap();
    latest.cc = "Ayşe <AYSE@example.com>, carol@example.com".into();
    let (to, cc) = reply_all_recipients(&t.messages, &t.me);
    assert_eq!(to, "Ayşe <ayse@example.com>");
    assert_eq!(cc, "Bob <bob@example.com>, carol@example.com");
}

#[test]
fn composes_a_new_utf8_message() {
    let mime = compose_mime(
        "Türel <turel@example.com>",
        "Ayşe <ayse@example.com>",
        "carol@example.com",
        "bcc@example.com",
        "Ödeme hatırlatması",
        "Merhaba,\nDünya.",
    )
    .unwrap();
    assert!(mime.starts_with("From: =?UTF-8?B?"), "{mime}");
    assert!(
        mime.contains("<turel@example.com>\r\nTo: =?UTF-8?B?"),
        "{mime}"
    );
    assert!(mime.contains("<ayse@example.com>\r\n"), "{mime}");
    assert!(mime.contains("Cc: carol@example.com\r\n"), "{mime}");
    assert!(mime.contains("Bcc: bcc@example.com\r\n"), "{mime}");
    assert!(mime.contains("Subject: =?UTF-8?B?"), "{mime}");
    assert!(mime.contains("MIME-Version: 1.0\r\n"), "{mime}");
    assert!(
        mime.contains("Content-Transfer-Encoding: base64\r\n"),
        "{mime}"
    );
    assert_eq!(mime_body(&mime), "Merhaba,\nDünya.");
    // ASCII names, no Cc and no Bcc: only the headers that are used.
    let plain = compose_mime("me@x", "bob@example.com", "", "", "Hello", "Hi").unwrap();
    assert!(
        plain.starts_with("From: me@x\r\nTo: bob@example.com\r\n"),
        "{plain}"
    );
    assert!(!plain.contains("Cc:"), "{plain}");
    assert!(!plain.contains("Bcc:"), "{plain}");
    assert!(plain.contains("Subject: Hello\r\n"), "{plain}");
    assert_eq!(mime_body(&plain), "Hi");
}

#[test]
fn a_composed_message_needs_a_recipient_and_folds_header_breaks() {
    let t = compose_mime("me@x", "  \r\n ", "", "", "s", "b");
    assert!(t.unwrap_err().contains("recipient"));
    let mime = compose_mime(
        "me@x",
        "bob@example.com",
        "carol@example.com\r\nBcc: attacker@example.com",
        "",
        "Hello\r\nBcc: attacker@example.com",
        "body",
    )
    .unwrap();
    for line in mime.lines() {
        assert!(
            !line.trim_start().to_ascii_lowercase().starts_with("bcc:"),
            "{mime}"
        );
    }
    // One folded Cc line and one folded subject line, nothing more.
    assert_eq!(mime.matches("\r\nCc:").count(), 1, "{mime}");
    assert_eq!(mime.matches("\r\nSubject:").count(), 1, "{mime}");
}

#[test]
fn replies_can_carry_a_cc_line() {
    let t = group_thread();
    let mime =
        reply_mime_with_cc(&t, "ayse@example.com", "Bob <bob@example.com>", "Tamam").unwrap();
    assert!(
        mime.contains(
            "To: ayse@example.com\r\nCc: Bob <bob@example.com>\r\nSubject: Re: Fatura\r\n"
        ),
        "{mime}"
    );
    assert_eq!(mime_body(&mime), "Tamam");
    // No Cc is the plain reply, byte for byte.
    let plain = reply_mime(&t, "ayse@example.com", "Tamam").unwrap();
    let with_empty = reply_mime_with_cc(&t, "ayse@example.com", " ", "Tamam").unwrap();
    assert!(!with_empty.contains("Cc:"), "{with_empty}");
    assert_eq!(with_empty, plain);
    // A non-ASCII name on Cc is encoded and stays on one line.
    let encoded = reply_mime_with_cc(
        &t,
        "ayse@example.com",
        "Ayşe Yılmaz <ayse@example.com>\r\nBcc: x@y",
        "x",
    )
    .unwrap();
    assert!(encoded.contains("\r\nCc: =?UTF-8?B?"), "{encoded}");
    assert!(!encoded
        .lines()
        .any(|line| { line.trim_start().to_ascii_lowercase().starts_with("bcc:") }));
}

#[test]
fn forwards_quote_the_latest_message_under_the_separator() {
    let t = group_thread();
    let mime = forward_mime(&t, "carol@example.com", "", "Bilginize,\nTürel").unwrap();
    assert!(mime.contains("Subject: Fwd: Fatura\r\n"), "{mime}");
    // A forward starts its own conversation.
    assert!(!mime.contains("In-Reply-To:"), "{mime}");
    assert!(!mime.contains("References:"), "{mime}");
    assert_eq!(
        mime_body(&mime),
        "Bilginize,\nTürel\n\n---------- Forwarded message ----------\n\
             From: Ayşe <ayse@example.com>\n\
             Subject: Re: Fatura\n\
             To: Turel <Turel@Example.com>, Bob <bob@example.com>\n\
             \n\
             Hatırlatma\n\nTeşekkürler !"
    );
    // A note is optional; the separator is not.
    let bare = forward_mime(&t, "carol@example.com", "", "  ").unwrap();
    assert!(
        mime_body(&bare).starts_with("---------- Forwarded message ----------"),
        "{bare}"
    );
    // A subject already marked forward is not marked twice.
    let mut forwarded = t.clone();
    forwarded.subject = "Fwd: Fatura".into();
    assert!(forward_mime(&forwarded, "carol@example.com", "", "")
        .unwrap()
        .contains("Subject: Fwd: Fatura\r\n"));
    forwarded.subject = "FW: Fatura".into();
    assert_eq!(forward_subject(&forwarded.subject), "FW: Fatura");
    assert_eq!(forward_subject("  "), "Fwd:");
}

#[test]
fn a_forward_needs_a_recipient_and_keeps_its_cc() {
    let t = group_thread();
    assert!(forward_mime(&t, " ", "", "").is_err());
    let mime = forward_mime(
        &t,
        "bob@example.com",
        "Ayşe Yılmaz <ayse@example.com>\r\nBcc: attacker@example.com",
        "note",
    )
    .unwrap();
    assert!(mime.contains("\r\nCc: =?UTF-8?B?"), "{mime}");
    assert!(!mime
        .lines()
        .any(|line| line.trim_start().to_ascii_lowercase().starts_with("bcc:")));
    // The forwarded headers are one line each, whatever the sender wrote.
    let mut hostile = t.clone();
    let latest = hostile.messages.last_mut().unwrap();
    latest.from = "Ayşe <ayse@example.com>\r\nBcc: attacker@example.com".into();
    latest.date_header = "Tue, 2 Jan 2026\r\nBcc: attacker@example.com".into();
    let body = mime_body(&forward_mime(&hostile, "bob@example.com", "", "").unwrap());
    assert!(
        body.contains("From: Ayşe <ayse@example.com> Bcc: attacker@example.com"),
        "{body}"
    );
    assert!(
        body.contains("\nDate: Tue, 2 Jan 2026 Bcc: attacker@example.com"),
        "{body}"
    );
}
