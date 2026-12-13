/*!
This file is part of CycloneDX SBOM plugin for yarn.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

   http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.

SPDX-License-Identifier: Apache-2.0
Copyright (c) OWASP Foundation. All Rights Reserved.
*/

// import submodules so to prevent load of unused not-tree-shakable dependencies - like 'AJV'
import { Utils as BomUUtils } from '@cyclonedx/cyclonedx-library/Contrib/Bom'
import type { Builders as FromNodePackageJsonBuilders } from '@cyclonedx/cyclonedx-library/Contrib/FromNodePackageJson'
import { Utils as LicenseUtils } from '@cyclonedx/cyclonedx-library/Contrib/License'
import { ComponentType, ExternalReferenceType, LicenseAcknowledgement } from '@cyclonedx/cyclonedx-library/Enums'
import type { License } from '@cyclonedx/cyclonedx-library/Models'
import { Bom, Component, ComponentEvidence, ExternalReference, NamedLicense, Property } from '@cyclonedx/cyclonedx-library/Models'
import type { FetchOptions, Locator, LocatorHash, Package, Project, Workspace } from '@yarnpkg/core'
import { Cache, structUtils, ThrowReport, YarnVersion } from '@yarnpkg/core'
import type { PortablePath } from '@yarnpkg/fslib'
import { Filename, ppath } from '@yarnpkg/fslib'
import { gitUtils as YarnPluginGitUtils } from '@yarnpkg/plugin-git'
import type { PackageURL } from "packageurl-js"

import { getBuildtimeInfo } from './_buildtimeInfo'
import {
  isString,
  normalizePackageManifest,
  tryRemoveSecretsFromUrl,
  trySanitizeGitUrl
} from './_helpers'
import type { PackageUrlFactory } from './factories'
import { LogPrefixes } from './logger'
import { PropertyNames, PropertyValueBool } from './properties'


type ManifestFetcher = (pkg: Package) => Promise<NonNullable<any>>
type LicenseEvidenceFetcher = (pkg: Package) => AsyncGenerator<License>

interface BomBuilderOptions {
  lockfileOnly?: BomBuilder['lockfileOnly']
  omitDevDependencies?: BomBuilder['omitDevDependencies']
  metaComponentType?: BomBuilder['metaComponentType']
  reproducible?: BomBuilder['reproducible']
  shortPURLs?: BomBuilder['shortPURLs']
  gatherLicenseTexts?: BomBuilder['gatherLicenseTexts']
}

export class BomBuilder {
  readonly toolBuilder: FromNodePackageJsonBuilders.ToolBuilder
  readonly componentBuilder: FromNodePackageJsonBuilders.ComponentBuilder
  readonly purlFactory: PackageUrlFactory

  readonly lockfileOnly: boolean
  readonly omitDevDependencies: boolean
  readonly metaComponentType: ComponentType
  readonly reproducible: boolean
  readonly shortPURLs: boolean
  readonly gatherLicenseTexts: boolean

  readonly console: Console

  /* eslint-disable-next-line @typescript-eslint/max-params -- ack */
  constructor (
    toolBuilder: BomBuilder['toolBuilder'],
    componentBuilder: BomBuilder['componentBuilder'],
    purlFactory: BomBuilder['purlFactory'],
    options: BomBuilderOptions,
    console_: BomBuilder['console']
  ) {
    this.toolBuilder = toolBuilder
    this.componentBuilder = componentBuilder
    this.purlFactory = purlFactory

    this.lockfileOnly = options.lockfileOnly ?? false
    this.omitDevDependencies = options.omitDevDependencies ?? false
    this.metaComponentType = options.metaComponentType ?? ComponentType.Application
    this.reproducible = options.reproducible ?? false
    this.shortPURLs = options.shortPURLs ?? false
    this.gatherLicenseTexts = options.gatherLicenseTexts ?? false

    this.console = console_
  }

  async buildFromWorkspace (workspace: Workspace): Promise<Bom> {
    // @TODO make switch to disable load from fs
    const fetchManifest: ManifestFetcher = await this.makeManifestFetcher(workspace.project)
    const fetchLicenseEvidences: LicenseEvidenceFetcher = await this.makeLicenseEvidenceFetcher(workspace.project)

    const setLicensesDeclared = function (license: License): void {
      /* eslint-disable no-param-reassign -- intended */
      license.acknowledgement = LicenseAcknowledgement.Declared
      /* eslint-enable no-param-reassign */
    }

    const rootComponent: Component = this.makeComponentFromWorkspace(workspace, this.metaComponentType)
      ?? new DummyComponent(this.metaComponentType, 'RootComponent')
    rootComponent.licenses.forEach(setLicensesDeclared)

    const bom = new Bom()

    // region metadata

    bom.metadata.component = rootComponent

    for await (const toolC of this.makeToolCs()) {
      bom.metadata.tools.components.add(toolC)
    }

    if (this.reproducible) {
      bom.metadata.properties.add(
        new Property(PropertyNames.Reproducible, PropertyValueBool.True)
      )
    } else {
      bom.serialNumber = BomUUtils.randomSerialNumber()
      bom.metadata.timestamp = new Date()
    }

    // endregion metadata

    // region components

    const rootPackage = workspace.anchoredPackage
    if (this.omitDevDependencies) {
      for (const pkg of workspace.project.storedPackages.values()) {
        const locator = structUtils.isVirtualLocator(pkg)
          ? structUtils.devirtualizeLocator(pkg)
          : pkg
        const ws = workspace.project.tryWorkspaceByLocator(locator)
        if (ws === null) { continue }
        for (const devDep of ws.manifest.devDependencies.keys()) {
          pkg.dependencies.delete(devDep)
        }
      }
    }
    for await (const component of this.gatherDependencies(
      rootComponent, rootPackage,
      workspace.project,
      fetchManifest, fetchLicenseEvidences
    )) {
      component.licenses.forEach(setLicensesDeclared)

      this.console.info('%s add component for %s/%s@%s', LogPrefixes.INFO,
        component.group ?? '-',
        component.name,
        component.version ?? '-'
      )
      bom.components.add(component)
    }

    // endregion components

    return bom
  }

  private makeComponentFromWorkspace (workspace: Workspace, type?: ComponentType  ): Component | undefined {
    return this.makeComponent(workspace.anchoredLocator, workspace.manifest.raw, type)
  }

  private async makeManifestFetcher (project: Project): Promise<ManifestFetcher> {
    if (this.lockfileOnly) {
      /* eslint-disable-next-line @typescript-eslint/require-await -- needed for signature */
      return async function (): Promise<NonNullable<any>> {
        return {/* empty */}
      }
    }

    const fetcher = project.configuration.makeFetcher()
    const fetcherOptions: FetchOptions = {
      project,
      fetcher,
      cache: await Cache.find(project.configuration),
      checksums: project.storedChecksums,
      report: new ThrowReport(),
      cacheOptions: { skipIntegrityCheck: true }
    }
    return async function (pkg: Package): Promise<NonNullable<any>> {
      const { packageFs, prefixPath, releaseFs } = await fetcher.fetch(pkg, fetcherOptions)
      try {
        const manifestPath = ppath.join(prefixPath, Filename.manifest)
        return JSON.parse(await packageFs.readFilePromise(manifestPath, 'utf8')) ?? {}
      } finally {
        if (releaseFs !== undefined) {
          releaseFs()
        }
      }
    }
  }

  private async makeLicenseEvidenceFetcher (project: Project): Promise<LicenseEvidenceFetcher> {
    if (this.lockfileOnly) {
      return async function * (): AsyncGenerator<License> {
        /* no-op, yield nothing */
      }
    }

    const fetcher = project.configuration.makeFetcher()
    const fetcherOptions: FetchOptions = {
      project,
      fetcher,
      cache: await Cache.find(project.configuration),
      checksums: project.storedChecksums,
      report: new ThrowReport(),
      cacheOptions: { skipIntegrityCheck: true }
    }
    const console_ = this.console
    return async function * (pkg: Package): AsyncGenerator<License> {
      const { packageFs, prefixPath, releaseFs } = await fetcher.fetch(pkg, fetcherOptions)
      const leGatherer = new LicenseUtils.LicenseEvidenceGatherer<PortablePath>({fs: packageFs, path: ppath})
      const files = leGatherer.getFileAttachments(
        prefixPath,
        (error: Error): void => {
          /* c8 ignore next 2 */
          console_.info(error.message)
          console_.debug(error.message, error)
        }
      )
      try {
        for (const {file, text} of files) {
          yield new NamedLicense(`file: ${file}`, {text})
        }
      }
      /* c8 ignore next 3 */
      catch (e) {
        // generator will not throw before first `.nest()` is called ...
        console_.warn('collecting license evidence in', prefixPath, 'failed:', e)
      } finally {
        if (releaseFs !== undefined) {
          releaseFs()
        }
      }
    }
  }

  private async makeComponentFromPackage (
    pkg: Package,
    fetchManifest: ManifestFetcher,
    fetchLicenseEvidence: LicenseEvidenceFetcher,
    type?: ComponentType
  ): Promise<Component | undefined> {
    /* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment
      -- not unsafe! is not null nor undefined */
    const manifest = await fetchManifest(pkg)
    // the data in the manifest might be incomplete, so lets set the properties that yarn discovered and fixed
    /* eslint-disable-next-line @typescript-eslint/strict-boolean-expressions -- needed */
    manifest.name = pkg.scope ? `@${pkg.scope}/${pkg.name}` : pkg.name
    manifest.version = pkg.version
    const component = this.makeComponent(pkg, manifest, type)
    if (component === undefined) {
      return undefined
    }
    if (this.gatherLicenseTexts) {
      component.evidence = new ComponentEvidence()
      for await (const le of fetchLicenseEvidence(pkg)) {
        component.evidence.licenses.add(le)
      }
    }
    /* eslint-enable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment */
    return component
  }

  private makeComponent (locator: Locator, manifest: NonNullable<any>, type?: ComponentType  ): Component | undefined {
    // work with a deep copy, because `normalizePackageManifest()` might modify the data
    /* eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- ack */
    const manifestC = structuredClone(manifest)
    normalizePackageManifest(manifestC)
    const component = this.componentBuilder.makeComponent(manifestC, type)
    if (component === undefined) {
      this.console.debug('%s skip broken component: %j', LogPrefixes.DEBUG, locator)
      return undefined
    }

    switch (true) {
      case locator.reference.startsWith('workspace:'): {
        // @TODO: add CDX-Property for it - cdx:yarn:reference:workspace = $workspaceName
        // -- reminder: skip `workspace:.`
        break
      }
      case locator.reference.startsWith('npm:'): {
        // see https://github.com/yarnpkg/berry/blob/bfa6489467e0e11ee87268e01e38e4f7e8d4d4b0/packages/plugin-npm/sources/NpmHttpFetcher.ts#L51
        const { params } = structUtils.parseRange(locator.reference)
        if (params !== null && isString(params.__archiveUrl)) {
          component.externalReferences.add(new ExternalReference(
            tryRemoveSecretsFromUrl(params.__archiveUrl),
            ExternalReferenceType.Distribution,
            { comment: 'as detected from YarnLocator property "reference::__archiveUrl"' }
          ))
        }
        // For range and remap there are no concrete evidence how the resolution was done on install-time.
        // Therefore, do not do anything speculative.
        break
      }
      case YarnPluginGitUtils.isGitUrl(locator.reference): {
        component.externalReferences.add(new ExternalReference(
          trySanitizeGitUrl(locator.reference),
          ExternalReferenceType.VCS,
          { comment: 'as detected from YarnLocator property "reference"' }
        ))
        break
      }
      case locator.reference.startsWith('http:') || locator.reference.startsWith('https:'): {
        component.externalReferences.add(new ExternalReference(
          tryRemoveSecretsFromUrl(locator.reference),
          ExternalReferenceType.Distribution,
          { comment: 'as detected from YarnLocator property "reference"' }
        ))
        break
      }
      case locator.reference.startsWith('link:'): {
        // TODO: add CDX-Property for it - cdx:yarn:reference:link = relative path from workspace
        // see https://github.com/yarnpkg/berry/tree/master/packages/plugin-link
        break
      }
      case locator.reference.startsWith('portal:'): {
        // TODO: add CDX-Property for it - cdx:yarn:reference:portal = relative path from workspace
        // see https://github.com/yarnpkg/berry/tree/master/packages/plugin-link
        break
      }
      case locator.reference.startsWith('file:'): {
        // TODO: add CDX-Property for it  - cdx:yarn:reference:portal = relative path from workspace
        // see https://github.com/yarnpkg/berry/tree/master/packages/plugin-file
        break
      }
      default:
        break
    }

    component.purl = this.finalizePurl(this.purlFactory.makeFromLocatedManifest(
      locator,
      manifest // eslint-disable-line @typescript-eslint/no-unsafe-argument -- false positive
    ))

    component.bomRef.value = structUtils.prettyLocatorNoColors(locator)

    return component
  }

  private finalizePurl (purl: PackageURL|undefined): string|undefined {
    if (purl === undefined) { return purl }
    if (this.shortPURLs) {
      /* eslint-disable no-param-reassign -- ack */
      purl.qualifiers = undefined
      purl.subpath = undefined
      /* eslint-enable no-param-reassign */
    }
    return purl.toString()
  }

  private async * makeToolCs (): AsyncGenerator<Component> {
    yield new Component(ComponentType.Application, 'yarn', { version: YarnVersion ?? undefined })
    for (const pd of Object.values(await getBuildtimeInfo())) {
      const toolC = this.componentBuilder.makeComponent(pd, ComponentType.Library)
      if (toolC !== undefined) {
        yield toolC
      }
    }
  }

  private * getDeps (pkg: Package, project: Project): Generator<Package> {
    for (const depDesc of pkg.dependencies.values()) {
      const depRes = project.storedResolutions.get(depDesc.descriptorHash)
      if (typeof depRes === 'undefined') {
        throw new Error(`missing depRes for : ${depDesc.descriptorHash}`)
      }
      const depPackage = project.storedPackages.get(depRes)
      if (typeof depPackage === 'undefined') {
        throw new Error(`missing depPackage for depRes: ${depRes}`)
      }
      yield depPackage
    }
  }

  /* eslint-disable-next-line @typescript-eslint/max-params -- ack */
  async * gatherDependencies (
    component: Component, pkg: Package,
    project: Project,
    fetchManifest: ManifestFetcher,
    fetchLicenseEvidences: LicenseEvidenceFetcher
  ): AsyncGenerator<Component> {
    // ATTENTION: multiple packages may have the same `identHash`, but the `locatorHash` is unique.
    const knownComponents = new Map<LocatorHash, Component>([[pkg.locatorHash, component]])
    type pendingType = [Package, Component]
    const pending: pendingType[] = [[pkg, component]]
    let pendingEntry  // eslint-disable-line @typescript-eslint/init-declarations -- ack
    while ((pendingEntry = pending.pop()) !== undefined) {
      const [pendingPkg, pendingComponent] = pendingEntry
      for (const depPkg of this.getDeps(pendingPkg, project)) {
        let depComponent = knownComponents.get(depPkg.locatorHash)
        if (depComponent === undefined) {
          const _depIDN = structUtils.prettyLocatorNoColors(depPkg)
          /* eslint-disable-next-line  no-await-in-loop -- ack */
          const _depC = await this.makeComponentFromPackage(depPkg,
            fetchManifest, fetchLicenseEvidences)
          if (_depC === undefined) {
            depComponent = new DummyComponent(ComponentType.Library, `InterferedDependency.${_depIDN}`)
            this.console.warn('%s InterferedDependency %j', LogPrefixes.WARN, _depIDN)
          } else {
            depComponent = _depC
            this.console.debug('%s built component %j: %j', LogPrefixes.DEBUG, _depIDN, depComponent)
          }
          yield depComponent
          knownComponents.set(depPkg.locatorHash, depComponent)
          pending.push([depPkg, depComponent])
        }
        pendingComponent.dependencies.add(depComponent.bomRef)
      }
    }
  }
}

class DummyComponent extends Component {
  constructor (type: Component['type'], name: Component['name']) {
    super(type, `DummyComponent.${name}`, {
      bomRef: `DummyComponent.${name}`,
      description: `This is a dummy component "${name}" that fills the gap where the actual built failed.`
    })
  }
}
