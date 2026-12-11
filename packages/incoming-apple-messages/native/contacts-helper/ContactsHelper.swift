import CommonCrypto
import Contacts
import Foundation

struct HelperContact: Encodable {
  let externalId: String
  let displayName: String?
  let phones: [String]
  let emails: [String]
}

struct HelperLabeledEmail: Encodable {
  let value: String
  let type: String?
  let isPrimary: Bool
}

struct HelperLabeledPhone: Encodable {
  let value: String
  let type: String?
  let isPrimary: Bool
}

struct HelperOrganization: Encodable {
  let name: String?
  let title: String?
}

struct HelperAddress: Encodable {
  let street: String?
  let city: String?
  let region: String?
  let postalCode: String?
  let country: String?
  let type: String?
}

struct HelperFullContact: Encodable {
  let externalContactId: String
  let providerVersion: String
  let displayName: String?
  let givenName: String?
  let familyName: String?
  let nicknames: [String]
  let emails: [HelperLabeledEmail]
  let phones: [HelperLabeledPhone]
  let birthday: String?
  let organization: HelperOrganization?
  let addresses: [HelperAddress]
}

struct HelperResponse: Encodable {
  let status: String
  let contacts: [HelperContact]?
  let fullContacts: [HelperFullContact]?
}

struct HelperPatchOperation: Decodable {
  let field: String
  let operation: String
  let value: String
  let previousValue: String?
  let label: String?
}

struct HelperPatchInput: Decodable {
  let externalContactId: String
  let executionKey: String?
  let expectedVersion: String?
  let patchOperations: [HelperPatchOperation]
}

struct HelperPatchResponse: Encodable {
  let status: String
  let applied: Bool
  let conflict: Bool
  let currentVersion: String?
  let errorCode: String?
}

func mapAuthorizationStatus(_ status: CNAuthorizationStatus) -> String {
  switch status {
  case .authorized:
    return "authorized"
  case .denied:
    return "denied"
  case .restricted:
    return "restricted"
  case .notDetermined:
    return "not_determined"
  @unknown default:
    if #available(macOS 14.0, *), status.rawValue == 4 {
      return "authorized"
    }
    return "denied"
  }
}

func writeJsonEncodable<T: Encodable>(_ value: T) {
  let encoder = JSONEncoder()
  encoder.outputFormatting = [.sortedKeys]
  do {
    let data = try encoder.encode(value)
    if let json = String(data: data, encoding: .utf8) {
      FileHandle.standardOutput.write(Data((json + "\n").utf8))
    }
  } catch {
    fputs("{\"error\":\"json_encode_failed\"}\n", stderr)
    exit(1)
  }
}

func trimmedOrNil(_ raw: String?) -> String? {
  guard let value = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else {
    return nil
  }
  return value
}

func sha256Hex(_ input: String) -> String {
  let data = Data(input.utf8)
  var digest = [UInt8](repeating: 0, count: Int(CC_SHA256_DIGEST_LENGTH))
  data.withUnsafeBytes { bytes in
    _ = CC_SHA256(bytes.baseAddress, CC_LONG(data.count), &digest)
  }
  return digest.map { String(format: "%02x", $0) }.joined()
}

func mapContactLabel(_ rawLabel: String?) -> String? {
  guard let rawLabel = rawLabel else { return nil }
  switch rawLabel {
  case CNLabelHome:
    return "home"
  case CNLabelWork:
    return "work"
  case CNLabelPhoneNumberMobile:
    return "mobile"
  case CNLabelPhoneNumberMain:
    return "main"
  case CNLabelOther:
    return "other"
  default:
    let localized = CNLabeledValue<NSString>.localizedString(forLabel: rawLabel)
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .lowercased()
    return localized.isEmpty ? nil : localized
  }
}

func cnLabelForInput(_ raw: String?, isPhone: Bool) -> String {
  switch raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
  case "work":
    return CNLabelWork
  case "home", "personal":
    return CNLabelHome
  case "mobile", "cell":
    return isPhone ? CNLabelPhoneNumberMobile : CNLabelOther
  default:
    return isPhone ? CNLabelPhoneNumberMobile : CNLabelOther
  }
}

func formatBirthday(_ dc: DateComponents?) -> String? {
  guard let dc = dc, let month = dc.month, let day = dc.day else {
    return nil
  }
  guard (1...12).contains(month), (1...31).contains(day) else {
    return nil
  }
  if let year = dc.year, year > 0, year != NSDateComponentUndefined {
    return String(format: "%04d-%02d-%02d", year, month, day)
  }
  return String(format: "--%02d-%02d", month, day)
}

func parseBirthday(_ raw: String) -> DateComponents? {
  let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
  if trimmed.hasPrefix("--") {
    let parts = trimmed.dropFirst(2).split(separator: "-")
    guard parts.count == 2, let m = Int(parts[0]), let d = Int(parts[1]),
          (1...12).contains(m), (1...31).contains(d) else {
      return nil
    }
    var dc = DateComponents()
    dc.month = m
    dc.day = d
    return dc
  }
  let parts = trimmed.split(separator: "-")
  guard parts.count == 3, let y = Int(parts[0]), let m = Int(parts[1]), let d = Int(parts[2]),
        y > 0, (1...12).contains(m), (1...31).contains(d) else {
    return nil
  }
  var dc = DateComponents()
  dc.year = y
  dc.month = m
  dc.day = d
  return dc
}

func fullFetchKeys() -> [CNKeyDescriptor] {
  return [
    CNContactIdentifierKey as CNKeyDescriptor,
    CNContactFormatter.descriptorForRequiredKeys(for: .fullName),
    CNContactGivenNameKey as CNKeyDescriptor,
    CNContactFamilyNameKey as CNKeyDescriptor,
    CNContactNicknameKey as CNKeyDescriptor,
    CNContactOrganizationNameKey as CNKeyDescriptor,
    CNContactJobTitleKey as CNKeyDescriptor,
    CNContactPhoneNumbersKey as CNKeyDescriptor,
    CNContactEmailAddressesKey as CNKeyDescriptor,
    CNContactBirthdayKey as CNKeyDescriptor,
    CNContactPostalAddressesKey as CNKeyDescriptor,
  ]
}

func buildFullContact(_ contact: CNContact) -> HelperFullContact {
  let formatted = trimmedOrNil(CNContactFormatter.string(from: contact, style: .fullName))
  let givenName = trimmedOrNil(contact.givenName)
  let familyName = trimmedOrNil(contact.familyName)
  let nickname = trimmedOrNil(contact.nickname)
  let orgName = trimmedOrNil(contact.organizationName)
  let jobTitle = trimmedOrNil(contact.jobTitle)
  let displayName = formatted ?? nickname ?? orgName

  let emails: [HelperLabeledEmail] = contact.emailAddresses.enumerated().compactMap { idx, entry in
    guard let val = trimmedOrNil(entry.value as String) else { return nil }
    return HelperLabeledEmail(value: val, type: mapContactLabel(entry.label), isPrimary: idx == 0)
  }

  let phones: [HelperLabeledPhone] = contact.phoneNumbers.enumerated().compactMap { idx, entry in
    guard let val = trimmedOrNil(entry.value.stringValue) else { return nil }
    return HelperLabeledPhone(value: val, type: mapContactLabel(entry.label), isPrimary: idx == 0)
  }

  let birthday = formatBirthday(contact.birthday)
  let organization: HelperOrganization? = (orgName != nil || jobTitle != nil)
    ? HelperOrganization(name: orgName, title: jobTitle)
    : nil

  let addresses: [HelperAddress] = contact.postalAddresses.map { entry in
    let postal = entry.value
    return HelperAddress(
      street: trimmedOrNil(postal.street),
      city: trimmedOrNil(postal.city),
      region: trimmedOrNil(postal.state),
      postalCode: trimmedOrNil(postal.postalCode),
      country: trimmedOrNil(postal.country),
      type: mapContactLabel(entry.label)
    )
  }

  let versionSeed = [
    contact.identifier,
    displayName ?? "",
    givenName ?? "",
    familyName ?? "",
    nickname ?? "",
    orgName ?? "",
    jobTitle ?? "",
    birthday ?? "",
    emails.map { "\($0.type ?? ""):\($0.value)" }.joined(separator: ","),
    phones.map { "\($0.type ?? ""):\($0.value)" }.joined(separator: ","),
    addresses.map { "\($0.street ?? "")|\($0.city ?? "")|\($0.postalCode ?? "")" }.joined(separator: ";"),
  ].joined(separator: "\u{1F}")

  return HelperFullContact(
    externalContactId: contact.identifier,
    providerVersion: sha256Hex(versionSeed).prefix(16).description,
    displayName: displayName,
    givenName: givenName,
    familyName: familyName,
    nicknames: nickname.map { [$0] } ?? [],
    emails: emails,
    phones: phones,
    birthday: birthday,
    organization: organization,
    addresses: addresses
  )
}

func fetchAuthorizedContacts() -> [HelperContact] {
  let store = CNContactStore()
  let keys: [CNKeyDescriptor] = [
    CNContactIdentifierKey as CNKeyDescriptor,
    CNContactFormatter.descriptorForRequiredKeys(for: .fullName),
    CNContactNicknameKey as CNKeyDescriptor,
    CNContactOrganizationNameKey as CNKeyDescriptor,
    CNContactPhoneNumbersKey as CNKeyDescriptor,
    CNContactEmailAddressesKey as CNKeyDescriptor,
  ]
  let request = CNContactFetchRequest(keysToFetch: keys)
  var results: [HelperContact] = []

  do {
    try store.enumerateContacts(with: request) { contact, _ in
      let formatted = trimmedOrNil(CNContactFormatter.string(from: contact, style: .fullName))
      let fallback = trimmedOrNil(contact.nickname) ?? trimmedOrNil(contact.organizationName)
      let displayName = formatted ?? fallback
      let phones = contact.phoneNumbers.compactMap { trimmedOrNil($0.value.stringValue) }
      let emails = contact.emailAddresses.compactMap { trimmedOrNil($0.value as String) }
      if !phones.isEmpty || !emails.isEmpty {
        results.append(
          HelperContact(
            externalId: contact.identifier,
            displayName: displayName,
            phones: phones,
            emails: emails
          )
        )
      }
    }
  } catch {
    let nsErr = error as NSError
    let safeDomain = nsErr.domain.replacingOccurrences(of: "\"", with: "")
    fputs("{\"error\":\"contacts_fetch_failed\",\"domain\":\"\(safeDomain)\",\"code\":\(nsErr.code)}\n", stderr)
    return []
  }

  return results
}

func fetchFullAuthorizedContacts() -> [HelperFullContact] {
  let store = CNContactStore()
  let request = CNContactFetchRequest(keysToFetch: fullFetchKeys())
  var results: [HelperFullContact] = []

  do {
    try store.enumerateContacts(with: request) { contact, _ in
      results.append(buildFullContact(contact))
    }
  } catch {
    let nsErr = error as NSError
    let safeDomain = nsErr.domain.replacingOccurrences(of: "\"", with: "")
    fputs("{\"error\":\"contacts_fetch_full_failed\",\"domain\":\"\(safeDomain)\",\"code\":\(nsErr.code)}\n", stderr)
    return []
  }

  return results
}

func digitsOnly(_ raw: String) -> String {
  return String(raw.unicodeScalars.filter { CharacterSet.decimalDigits.contains($0) })
}

func applyPatchRequest(_ input: HelperPatchInput) -> HelperPatchResponse {
  let status = mapAuthorizationStatus(CNContactStore.authorizationStatus(for: .contacts))
  guard status == "authorized" else {
    return HelperPatchResponse(
      status: status,
      applied: false,
      conflict: false,
      currentVersion: nil,
      errorCode: "unauthorized"
    )
  }

  let store = CNContactStore()
  let contact: CNContact
  do {
    contact = try store.unifiedContact(withIdentifier: input.externalContactId, keysToFetch: fullFetchKeys())
  } catch {
    return HelperPatchResponse(
      status: "authorized",
      applied: false,
      conflict: false,
      currentVersion: nil,
      errorCode: "contact_not_found"
    )
  }

  let beforeSnapshot = buildFullContact(contact)
  if let expected = trimmedOrNil(input.expectedVersion), expected != beforeSnapshot.providerVersion {
    return HelperPatchResponse(
      status: "authorized",
      applied: false,
      conflict: true,
      currentVersion: beforeSnapshot.providerVersion,
      errorCode: "version_conflict"
    )
  }

  guard let mutable = contact.mutableCopy() as? CNMutableContact else {
    return HelperPatchResponse(
      status: "authorized",
      applied: false,
      conflict: false,
      currentVersion: beforeSnapshot.providerVersion,
      errorCode: "mutable_copy_failed"
    )
  }

  var emails = mutable.emailAddresses
  var phones = mutable.phoneNumbers
  var addresses = mutable.postalAddresses

  for patch in input.patchOperations {
    let field = patch.field.lowercased()
    let op = patch.operation.lowercased()
    let value = patch.value.trimmingCharacters(in: .whitespacesAndNewlines)

    switch field {
    case "email":
      let normalized = value.lowercased()
      let matchTarget = (op == "update" ? (patch.previousValue ?? value) : value)
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased()
      let idx = emails.firstIndex { ($0.value as String).trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == matchTarget }
      let label = cnLabelForInput(patch.label, isPhone: false)
      if op == "add" {
        if idx == nil {
          emails.append(CNLabeledValue(label: label, value: normalized as NSString))
        }
      } else if op == "update" {
        if let idx = idx {
          emails[idx] = CNLabeledValue(label: label, value: normalized as NSString)
        } else {
          emails.append(CNLabeledValue(label: label, value: normalized as NSString))
        }
      } else if op == "remove", let idx = idx {
        emails.remove(at: idx)
      }

    case "phone":
      let targetDigits = digitsOnly(op == "update" ? (patch.previousValue ?? value) : value)
      let idx = phones.firstIndex { digitsOnly($0.value.stringValue) == targetDigits }
      let label = cnLabelForInput(patch.label, isPhone: true)
      if op == "add" {
        if idx == nil {
          phones.append(CNLabeledValue(label: label, value: CNPhoneNumber(stringValue: value)))
        }
      } else if op == "update" {
        if let idx = idx {
          phones[idx] = CNLabeledValue(label: label, value: CNPhoneNumber(stringValue: value))
        } else {
          phones.append(CNLabeledValue(label: label, value: CNPhoneNumber(stringValue: value)))
        }
      } else if op == "remove", let idx = idx {
        phones.remove(at: idx)
      }

    case "nickname":
      if op == "remove" {
        mutable.nickname = ""
      } else {
        mutable.nickname = value
      }

    case "organization":
      if op == "remove" {
        if patch.label?.lowercased() == "title" {
          mutable.jobTitle = ""
        } else {
          mutable.organizationName = ""
        }
      } else if patch.label?.lowercased() == "title" {
        mutable.jobTitle = value
      } else {
        mutable.organizationName = value
      }

    case "birthday":
      if op == "remove" {
        mutable.birthday = nil
      } else if let dc = parseBirthday(value) {
        mutable.birthday = dc
      }

    case "address":
      let label = cnLabelForInput(patch.label, isPhone: false)
      let matchStreet = (op == "update" ? (patch.previousValue ?? value) : value)
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased()
      let idx = addresses.firstIndex { $0.value.street.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == matchStreet }
      if op == "remove" {
        if let idx = idx {
          addresses.remove(at: idx)
        }
      } else {
        let addr = CNMutablePostalAddress()
        addr.street = value
        if op == "update", let idx = idx {
          addresses[idx] = CNLabeledValue(label: label, value: addr)
        } else if idx == nil {
          addresses.append(CNLabeledValue(label: label, value: addr))
        }
      }

    default:
      break
    }
  }

  mutable.emailAddresses = emails
  mutable.phoneNumbers = phones
  mutable.postalAddresses = addresses

  let saveRequest = CNSaveRequest()
  saveRequest.update(mutable)

  do {
    try store.execute(saveRequest)
  } catch {
    return HelperPatchResponse(
      status: "authorized",
      applied: false,
      conflict: false,
      currentVersion: beforeSnapshot.providerVersion,
      errorCode: "save_failed"
    )
  }

  let updatedVersion: String?
  if let refreshed = try? store.unifiedContact(withIdentifier: input.externalContactId, keysToFetch: fullFetchKeys()) {
    updatedVersion = buildFullContact(refreshed).providerVersion
  } else {
    updatedVersion = nil
  }

  return HelperPatchResponse(
    status: "authorized",
    applied: true,
    conflict: false,
    currentVersion: updatedVersion,
    errorCode: nil
  )
}

let args = Array(CommandLine.arguments.dropFirst())
guard let mode = args.first, args.count == 1 else {
  fputs("{\"error\":\"usage: mnevie-contacts-helper [--status|--request|--fetch|--fetch-full|--apply-patch]\"}\n", stderr)
  exit(2)
}

switch mode {
case "--status":
  let status = CNContactStore.authorizationStatus(for: .contacts)
  writeJsonEncodable(HelperResponse(status: mapAuthorizationStatus(status), contacts: nil, fullContacts: nil))

case "--request":
  let initialStatus = CNContactStore.authorizationStatus(for: .contacts)
  if initialStatus == .notDetermined {
    final class RequestState: @unchecked Sendable {
      let lock = NSLock()
      var completed = false
      var error: NSError?
    }
    let state = RequestState()
    let store = CNContactStore()
    store.requestAccess(for: .contacts) { _, err in
      state.lock.lock()
      state.error = err as NSError?
      state.completed = true
      state.lock.unlock()
      CFRunLoopWakeUp(CFRunLoopGetMain())
    }
    let deadline = Date().addingTimeInterval(60)
    while Date() < deadline {
      state.lock.lock()
      let isDone = state.completed
      state.lock.unlock()
      if isDone {
        break
      }
      _ = RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.05))
    }
    state.lock.lock()
    let didComplete = state.completed
    let capturedError = state.error
    state.lock.unlock()
    if !didComplete {
      fputs("{\"error\":\"contacts_request_timeout\"}\n", stderr)
    } else if let nsErr = capturedError {
      let safeDomain = nsErr.domain.replacingOccurrences(of: "\"", with: "")
      fputs("{\"error\":\"contacts_request_failed\",\"domain\":\"\(safeDomain)\",\"code\":\(nsErr.code)}\n", stderr)
    }
  }
  let finalStatus = CNContactStore.authorizationStatus(for: .contacts)
  writeJsonEncodable(HelperResponse(status: mapAuthorizationStatus(finalStatus), contacts: nil, fullContacts: nil))

case "--fetch":
  let currentStatus = CNContactStore.authorizationStatus(for: .contacts)
  let mapped = mapAuthorizationStatus(currentStatus)
  if mapped != "authorized" {
    writeJsonEncodable(HelperResponse(status: mapped, contacts: [], fullContacts: nil))
  } else {
    let contacts = fetchAuthorizedContacts()
    writeJsonEncodable(HelperResponse(status: "authorized", contacts: contacts, fullContacts: nil))
  }

case "--fetch-full":
  let currentStatus = CNContactStore.authorizationStatus(for: .contacts)
  let mapped = mapAuthorizationStatus(currentStatus)
  if mapped != "authorized" {
    writeJsonEncodable(HelperResponse(status: mapped, contacts: nil, fullContacts: []))
  } else {
    let contacts = fetchFullAuthorizedContacts()
    writeJsonEncodable(HelperResponse(status: "authorized", contacts: nil, fullContacts: contacts))
  }

case "--apply-patch":
  let stdinData = FileHandle.standardInput.readDataToEndOfFile()
  guard let input = try? JSONDecoder().decode(HelperPatchInput.self, from: stdinData) else {
    writeJsonEncodable(HelperPatchResponse(status: "authorized", applied: false, conflict: false, currentVersion: nil, errorCode: "invalid_patch_json"))
    exit(0)
  }
  writeJsonEncodable(applyPatchRequest(input))

default:
  fputs("{\"error\":\"unknown_flag\"}\n", stderr)
  exit(2)
}
